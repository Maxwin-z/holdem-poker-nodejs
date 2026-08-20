import {
  DeleteOutlined,
  PlusOutlined,
  RobotOutlined,
} from "@ant-design/icons";
import { Button, Modal, Popconfirm, Select, Switch, Tag, Tooltip } from "antd";
import { useState } from "react";
import type { BotEngine, BotStyleSelection } from "../../ApiType";
import {
  ws_addBot,
  ws_removeBot,
  ws_setBotAutoReveal,
  ws_setFixedDepth,
} from "../../app/websocket";
import { useAppSelector } from "../../app/hooks";
import { selectRoom } from "./roomSlice";

const STYLE_LABELS = {
  random: "随机",
  standard: "Standard",
  tight: "Tight",
  loose: "Loose",
};

/**
 * 两个引擎不是二选一的对手，是两层：GTO 先查预计算解，查不到的局面落回同一个
 * 蒸馏模型。所以「GTO」= 模型 + 覆盖到的地方换成解，不会比模型更差。
 */
const ENGINE_LABELS: Record<BotEngine, string> = {
  model: "蒸馏模型",
  gto: "GTO 策略库",
};

const ENGINE_HINTS: Record<BotEngine, string> = {
  model: "一直使用蒸馏神经网络（现网既有行为）",
  gto: "单挑翻后局面查预计算解；未覆盖的地方自动落回蒸馏模型",
};

export function BotManager() {
  const room = useAppSelector(selectRoom);
  const [open, setOpen] = useState(false);
  const [style, setStyle] = useState<BotStyleSelection>("random");
  const [engine, setEngine] = useState<BotEngine>("model");
  const bots = room?.users.filter((user) => user.isBot) || [];
  const seatedCount =
    room?.users.filter((user) => !user.isSpectator).length || 0;

  return (
    <>
      <Tooltip title="管理AI机器人">
        <Button
          className="live-room-icon-button"
          icon={<RobotOutlined />}
          aria-label="管理AI机器人"
          onClick={() => setOpen(true)}
        />
      </Tooltip>
      <Modal
        visible={open}
        title="AI 机器人"
        footer={null}
        onCancel={() => setOpen(false)}
        destroyOnClose
        className="live-bot-manager"
      >
        <div className="live-bot-manager__add">
          <Select
            aria-label="AI机器人风格"
            value={style}
            onChange={(value) => setStyle(value as BotStyleSelection)}
          >
            {(Object.keys(STYLE_LABELS) as BotStyleSelection[]).map((value) => (
              <Select.Option value={value} key={value}>
                {STYLE_LABELS[value]}
              </Select.Option>
            ))}
          </Select>
          <Select
            aria-label="AI机器人引擎"
            value={engine}
            onChange={(value) => setEngine(value as BotEngine)}
          >
            {(Object.keys(ENGINE_LABELS) as BotEngine[]).map((value) => (
              <Select.Option value={value} key={value}>
                {ENGINE_LABELS[value]}
              </Select.Option>
            ))}
          </Select>
          <Button
            className="live-bot-manager__invite"
            type="primary"
            icon={<PlusOutlined />}
            disabled={seatedCount >= 10}
            onClick={() => ws_addBot(style, engine)}
          >
            邀请机器人
          </Button>
        </div>
        <p className="live-bot-manager__capacity">
          当前座位 {seatedCount}/10；随机风格的实际策略仅由系统内部决定。
        </p>
        <p className="live-bot-manager__capacity">{ENGINE_HINTS[engine]}</p>
        <div className="live-bot-manager__reveal">
          <div className="live-bot-manager__reveal-copy">
            <strong>AI自动秀牌</strong>
            <small>开启后，每手结算时所有AI机器人都会亮出手牌（含已弃牌）。</small>
          </div>
          <Switch
            aria-label="AI自动秀牌"
            checked={Boolean(room?.botAutoReveal)}
            disabled={bots.length === 0 && !room?.botAutoReveal}
            onChange={(checked) => ws_setBotAutoReveal(checked)}
          />
        </div>
        <div className="live-bot-manager__reveal">
          <div className="live-bot-manager__reveal-copy">
            <strong>固定深度（陪练）</strong>
            <small>
              开启后，每手结算完把所有人的筹码重置回买入深度。预计算策略库是在固定
              深度上解的，筹码一漂移就查不到解——实测 60 手，累计筹码 0/228 次可查，
              每手重置 19/230。
            </small>
          </div>
          <Switch
            aria-label="固定深度"
            checked={Boolean(room?.fixedDepth)}
            onChange={(checked) => ws_setFixedDepth(checked)}
          />
        </div>
        <div className="live-bot-manager__list">
          {bots.length === 0 ? (
            <div className="live-bot-manager__empty">还没有AI机器人</div>
          ) : (
            bots.map((bot) => (
              <div className="live-bot-manager__row" key={bot.id}>
                <span className="live-bot-manager__avatar">
                  <RobotOutlined />
                </span>
                <div>
                  <strong>{bot.name}</strong>
                  <Tag>{STYLE_LABELS[bot.botStyle || "standard"]}</Tag>
                  <Tag color={bot.botEngine === "gto" ? "green" : undefined}>
                    {ENGINE_LABELS[bot.botEngine || "model"]}
                  </Tag>
                </div>
                {bot.pendingBotRemoval ? (
                  <Tag color="orange">下一手离桌</Tag>
                ) : (
                  <Popconfirm
                    title="机器人会完成当前手，并从下一手开始离桌。"
                    okText="移除"
                    cancelText="取消"
                    onConfirm={() => ws_removeBot(bot.id)}
                  >
                    <Button
                      danger
                      type="text"
                      icon={<DeleteOutlined />}
                      aria-label={`移除${bot.name}`}
                    />
                  </Popconfirm>
                )}
              </div>
            ))
          )}
        </div>
      </Modal>
    </>
  );
}
