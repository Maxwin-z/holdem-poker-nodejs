#!/bin/zsh
# Cross-board / cross-range EV loss at the flop.
#  (C) cluster-representative borrowing: representative's strategy scored on the member board's table
#  (D) range borrowing: the S1-range solution scored on the six-max-range table of the same board
cd "$(dirname "$0")"
O=flop-out
echo "== (C) representative -> member"
node flop-score.js $O/8d7d2c_S1_root_thin_m1.json $O/7c4c2d_S1_root_thin_m1.json "rep 8c7c2d -> member 7c4c2d"
node flop-score.js $O/AsKh7d_S1_root_thin_m1.json $O/Ac6d2h_S1_root_thin_m1.json "rep AcKd7h -> member Ac6d2h"
node flop-score.js $O/Kc9d6h_S1_root_thin_m1.json $O/Qc7d5h_S1_root_thin_m1.json "rep Kc9d6h -> member Qc7d5h"
node flop-score.js $O/7c6c5c_S1_root_thin_m1.json $O/5c4c3c_S1_root_thin_m1.json "rep 7c6c5c -> member 5c4c3c"
echo "== (C) reverse: member -> representative"
node flop-score.js $O/7c4c2d_S1_root_thin_m1.json $O/8d7d2c_S1_root_thin_m1.json "member 7c4c2d -> rep 8c7c2d"
node flop-score.js $O/Ac6d2h_S1_root_thin_m1.json $O/AsKh7d_S1_root_thin_m1.json "member Ac6d2h -> rep AcKd7h"
echo "== (D) S1 (heads-up) ranges -> six-max BTN/BB ranges, same board"
for F in 7c6c5c AcKd7h QcQd4h; do
  SRC=$O/${F}_S1_root_thin_m1.json
  [ "$F" = "AcKd7h" ] && SRC=$O/AsKh7d_S1_root_thin_m1.json
  node flop-score.js $SRC $O/${F}_6max_root_thin_m1.json "S1 ranges -> 6max ranges on $F"
done
echo "== (D) reverse: six-max solution scored on the S1-range table"
for F in 7c6c5c AcKd7h QcQd4h; do
  DST=$O/${F}_S1_root_thin_m1.json
  [ "$F" = "AcKd7h" ] && DST=$O/AsKh7d_S1_root_thin_m1.json
  node flop-score.js $O/${F}_6max_root_thin_m1.json $DST "6max solution -> S1 table on $F"
done
