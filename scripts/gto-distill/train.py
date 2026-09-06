#!/usr/bin/env python3
"""Train the distilled postflop policy on solver mixed strategies (KL loss), PyTorch.

Reads the tensors written by encode.ts, splits by board group (held-out boards
never appear in training), trains a 2-hidden-layer MLP with a legal-slot mask,
early-stops on validation KL, and writes weights as JSON (plain lists) that
eval.js / a TypeScript forward pass can load.

  python3 train.py --data out/pilot --out out/model.json [--holdout 7c6c5c,AcKd7h] [--epochs 60]

Why KL to the full distribution and not argmax: the trainer needs the mixed
frequencies, and the previous net's 84% argmax accuracy hid a 3% pot EV loss
(docs/GTO_RESEARCH_2026-09.md §3.6).
"""
import argparse
import json
import math
import time

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F


def load(prefix):
    meta = json.load(open(prefix + ".meta.json"))
    n, d, s = meta["rows"], meta["featDim"], len(meta["slots"])
    X = np.fromfile(prefix + ".f32", dtype=np.float32).reshape(n, d)
    Y = np.fromfile(prefix + ".tgt.f32", dtype=np.float32).reshape(n, s)
    M = np.fromfile(prefix + ".mask.u8", dtype=np.uint8).reshape(n, s).astype(np.float32)
    return meta, X, Y, M


class Policy(nn.Module):
    def __init__(self, d_in, d_out, h1=256, h2=128):
        super().__init__()
        self.net = nn.Sequential(nn.Linear(d_in, h1), nn.ReLU(), nn.Linear(h1, h2), nn.ReLU(), nn.Linear(h2, d_out))

    def forward(self, x, mask):
        logits = self.net(x)
        return logits.masked_fill(mask <= 0, -1e9)


def kl(logits, target, weight, mask):
    # Only legal slots take part: the target has no mass elsewhere and the masked
    # logits are -1e9, so an unmasked sum would count 1e-6 * 1e9 per illegal slot.
    logp = F.log_softmax(logits, dim=-1)
    t = target.clamp_min(1e-6) * mask
    per = (mask * t * (t.clamp_min(1e-6).log() - logp)).sum(-1)
    return (per * weight).sum() / weight.sum()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--holdout", default="", help="comma-separated board groups kept out of training")
    ap.add_argument("--epochs", type=int, default=60)
    ap.add_argument("--batch", type=int, default=1024)
    ap.add_argument("--lr", type=float, default=1e-3)
    ap.add_argument("--seed", type=int, default=7)
    args = ap.parse_args()
    torch.manual_seed(args.seed)
    np.random.seed(args.seed)

    meta, X, Y, M = load(args.data)
    groups = np.array(meta["groups"])
    W = np.array(meta["weights"], dtype=np.float32)
    holdout = set(g for g in args.holdout.split(",") if g)
    test = np.isin(groups, list(holdout)) if holdout else np.zeros(len(groups), bool)
    # validation: 10% of the remaining boards, whole boards
    train_groups = np.array(sorted(set(groups[~test])))
    rng = np.random.default_rng(args.seed)
    rng.shuffle(train_groups)
    val_groups = set(train_groups[: max(1, len(train_groups) // 10)])
    val = np.isin(groups, list(val_groups)) & ~test
    train = ~test & ~val
    print(f"rows train {train.sum()} val {val.sum()} test {test.sum()} | boards train {len(train_groups) - len(val_groups)} val {len(val_groups)} test {len(holdout)}")

    mean = X[train].mean(0)
    # Floor the spread: a feature constant on the training boards (e.g. 'paired board'
    # when no paired board is in the split) would otherwise blow up on held-out rows.
    std = np.maximum(X[train].std(0), 0.05)
    Xn = (X - mean) / std
    dev = "mps" if torch.backends.mps.is_available() else "cpu"
    to = lambda a: torch.tensor(a, device=dev)
    Xt, Yt, Mt, Wt = to(Xn[train]), to(Y[train]), to(M[train]), to(W[train])
    Xv, Yv, Mv, Wv = to(Xn[val]), to(Y[val]), to(M[val]), to(W[val])

    model = Policy(X.shape[1], Y.shape[1]).to(dev)
    opt = torch.optim.Adam(model.parameters(), lr=args.lr, weight_decay=1e-5)
    best, best_state, patience = math.inf, None, 0
    n = Xt.shape[0]
    t0 = time.time()
    for epoch in range(args.epochs):
        model.train()
        perm = torch.randperm(n, device=dev)
        total = 0.0
        for i in range(0, n, args.batch):
            idx = perm[i : i + args.batch]
            loss = kl(model(Xt[idx], Mt[idx]), Yt[idx], Wt[idx], Mt[idx])
            opt.zero_grad()
            loss.backward()
            opt.step()
            total += loss.item() * len(idx)
        model.eval()
        with torch.no_grad():
            vl = kl(model(Xv, Mv), Yv, Wv, Mv).item()
        print(f"epoch {epoch + 1:3d}  train KL {total / n:.4f}  val KL {vl:.4f}  [{time.time() - t0:.0f}s]")
        if vl < best - 1e-4:
            best, patience = vl, 0
            best_state = {k: v.detach().cpu().clone() for k, v in model.state_dict().items()}
        else:
            patience += 1
            if patience >= 8:
                break
    model.load_state_dict(best_state)
    model.eval()
    if test.any():
        with torch.no_grad():
            tl = kl(model(to(Xn[test]), to(M[test])), to(Y[test]), to(W[test]), to(M[test])).item()
        print(f"held-out boards KL {tl:.4f}")
    layers = []
    for m in model.net:
        if isinstance(m, nn.Linear):
            layers.append({"W": m.weight.detach().cpu().numpy().T.tolist(), "b": m.bias.detach().cpu().numpy().tolist()})
    json.dump({"featDim": X.shape[1], "slots": meta["slots"], "mean": mean.tolist(), "std": std.tolist(), "layers": layers, "valKL": best, "holdout": sorted(holdout)}, open(args.out, "w"))
    print(f"wrote {args.out} (val KL {best:.4f})")


if __name__ == "__main__":
    main()
