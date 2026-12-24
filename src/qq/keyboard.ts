import { Predicate } from "effect";

export interface KeyboardButtonPermission {
  readonly type: number;
}

export interface KeyboardButtonAction {
  readonly type: number;
  readonly data: string;
  readonly permission: KeyboardButtonPermission;
  readonly click_limit?: number;
}

export interface KeyboardButtonRenderData {
  readonly label: string;
  readonly visited_label: string;
  readonly style: number;
}

export interface KeyboardButton {
  readonly id: string;
  readonly group_id?: string;
  readonly render_data: KeyboardButtonRenderData;
  readonly action: KeyboardButtonAction;
}

export interface KeyboardRow {
  readonly buttons: ReadonlyArray<KeyboardButton>;
}

export interface InlineKeyboard {
  readonly content: {
    readonly rows: ReadonlyArray<KeyboardRow>;
  };
}

export type InteractionScene = "guild" | "group" | "c2c" | "";

export interface QQInteractionEvent {
  readonly id: string;
  readonly type: number;
  readonly chatTypeCode: number;
  readonly scene: InteractionScene;
  readonly groupOpenId: string;
  readonly groupMemberOpenId: string;
  readonly userOpenId: string;
  readonly operatorOpenId: string;
  readonly buttonData: string;
  readonly buttonId: string;
}

const SCENE_MAP: ReadonlyMap<number, InteractionScene> = new Map([
  [0, "guild"],
  [1, "group"],
  [2, "c2c"],
]);

const truncateLabel = (text: string, maxLen: number): string => {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 1))}…`;
};

export interface ChoiceButtonSpec {
  readonly id: string;
  readonly label: string;
  readonly visitedLabel?: string;
  readonly data: string;
  readonly style?: 0 | 1;
}

/**
 * Builds a QQ Inline Keyboard with up to 5 rows (max 3 buttons per row for
 * readable labels, or 2 for longer labels). Returns null if specs is empty.
 */
export const buildInlineKeyboard = (
  groupId: string,
  specs: ReadonlyArray<ChoiceButtonSpec>,
  controlRow?: ReadonlyArray<ChoiceButtonSpec>,
): InlineKeyboard | null => {
  if (specs.length === 0 && (!controlRow || controlRow.length === 0)) {
    return null;
  }

  const maxOptionRows = controlRow && controlRow.length > 0 ? 4 : 5;
  const maxLabelLen = specs.reduce((m, s) => Math.max(m, s.label.length), 0);
  const perRow = maxLabelLen <= 8 ? 3 : 2;
  const maxOptions = maxOptionRows * perRow;

  const rows: Array<KeyboardRow> = [];
  const visibleSpecs = specs.slice(0, maxOptions);

  for (let i = 0; i < visibleSpecs.length; i += perRow) {
    const slice = visibleSpecs.slice(i, i + perRow);
    rows.push({
      buttons: slice.map((spec) => ({
        id: spec.id,
        group_id: groupId,
        render_data: {
          label: truncateLabel(spec.label, 18),
          visited_label: truncateLabel(
            spec.visitedLabel ?? `✓ ${spec.label}`,
            18,
          ),
          style: spec.style ?? 1,
        },
        action: {
          type: 1,
          data: spec.data,
          permission: { type: 2 },
          click_limit: 1,
        },
      })),
    });
  }

  if (controlRow && controlRow.length > 0 && rows.length < 5) {
    rows.push({
      buttons: controlRow.slice(0, 4).map((spec) => ({
        id: spec.id,
        group_id: groupId,
        render_data: {
          label: truncateLabel(spec.label, 16),
          visited_label: truncateLabel(spec.visitedLabel ?? spec.label, 16),
          style: spec.style ?? 0,
        },
        action: {
          type: 1,
          data: spec.data,
          permission: { type: 2 },
          click_limit: 1,
        },
      })),
    });
  }

  return rows.length > 0 ? { content: { rows } } : null;
};

export const parseInteractionEvent = (
  raw: unknown,
): QQInteractionEvent | null => {
  if (!Predicate.isObject(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const id = Predicate.isString(obj.id) ? obj.id : "";
  if (id.length === 0) {
    return null;
  }
  const chatTypeCode = Predicate.isNumber(obj.chat_type)
    ? obj.chat_type
    : Predicate.isString(obj.chat_type)
      ? Number(obj.chat_type) || 0
      : 0;
  const scene = SCENE_MAP.get(chatTypeCode) ?? "";
  const dataObj = Predicate.isObject(obj.data)
    ? (obj.data as Record<string, unknown>)
    : {};
  const resolved = Predicate.isObject(dataObj.resolved)
    ? (dataObj.resolved as Record<string, unknown>)
    : {};

  const type = Predicate.isNumber(dataObj.type) ? dataObj.type : 0;
  const groupOpenId = Predicate.isString(obj.group_openid)
    ? obj.group_openid
    : "";
  const groupMemberOpenId = Predicate.isString(obj.group_member_openid)
    ? obj.group_member_openid
    : "";
  const userOpenId = Predicate.isString(obj.user_openid) ? obj.user_openid : "";
  const resolverUserId = Predicate.isString(resolved.user_id)
    ? resolved.user_id
    : "";
  const operatorOpenId = groupMemberOpenId || userOpenId || resolverUserId;
  const buttonData = Predicate.isString(resolved.button_data)
    ? resolved.button_data
    : "";
  const buttonId = Predicate.isString(resolved.button_id)
    ? resolved.button_id
    : "";

  return {
    id,
    type,
    chatTypeCode,
    scene,
    groupOpenId,
    groupMemberOpenId,
    userOpenId,
    operatorOpenId,
    buttonData,
    buttonId,
  };
};
