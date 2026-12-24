import {
  buildInlineKeyboard,
  type ChoiceButtonSpec,
  type InlineKeyboard,
} from "../qq/keyboard.ts";

const MAX_FORM_BYTES = 1 << 20;
const MAX_FORM_FIELDS = 64;
const MAX_FORM_OPTIONS = 64;
const OTHER_LABEL_RE = /^other\b/i;

export interface FormOption {
  readonly label: string;
  readonly value: string;
  readonly description?: string;
}

export type FormFieldType =
  | "radio"
  | "checkbox"
  | "select"
  | "text"
  | "number"
  | "range"
  | "email"
  | "url"
  | "textarea";

export interface ParsedFormField {
  readonly name: string;
  readonly question: string;
  readonly header: string;
  readonly fieldType: FormFieldType;
  readonly multi: boolean;
  readonly options: ReadonlyArray<FormOption>;
  readonly defaultSelected: ReadonlyArray<boolean>;
  readonly allowOther: boolean;
  readonly required: boolean;
  readonly placeholder: string;
  readonly defaultValue: string;
  readonly min: number | null;
  readonly max: number | null;
  readonly minLength: number | null;
  readonly maxLength: number | null;
  readonly pattern: string | null;
}

export interface ParsedAskForm {
  readonly fields: ReadonlyArray<ParsedFormField>;
  readonly hiddenData: Readonly<Record<string, string>>;
}

interface HtmlElement {
  readonly type: "element";
  readonly tag: string;
  readonly attrs: ReadonlyMap<string, string>;
  readonly children: Array<HtmlNode>;
  parent: HtmlElement | null;
}

interface HtmlText {
  readonly type: "text";
  readonly text: string;
  parent: HtmlElement | null;
}

type HtmlNode = HtmlElement | HtmlText;

const VOID_TAGS: ReadonlySet<string> = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

const decodeHtmlEntities = (input: string): string =>
  input.replace(
    /&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g,
    (full, entity: string) => {
      switch (entity) {
        case "amp":
          return "&";
        case "lt":
          return "<";
        case "gt":
          return ">";
        case "quot":
          return '"';
        case "apos":
          return "'";
        case "nbsp":
          return " ";
        default: {
          if (entity.startsWith("#x") || entity.startsWith("#X")) {
            const code = Number.parseInt(entity.slice(2), 16);
            return Number.isFinite(code) ? String.fromCodePoint(code) : full;
          }
          if (entity.startsWith("#")) {
            const code = Number.parseInt(entity.slice(1), 10);
            return Number.isFinite(code) ? String.fromCodePoint(code) : full;
          }
          return full;
        }
      }
    },
  );

const parseAttributes = (raw: string): Map<string, string> => {
  const attrs = new Map<string, string>();
  const attrRe =
    /([^\s=/>"'`]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match: RegExpExecArray | null;
  while ((match = attrRe.exec(raw)) !== null) {
    const key = (match[1] ?? "").toLowerCase();
    if (key.length === 0) continue;
    const rawVal = match[2] ?? match[3] ?? match[4] ?? "";
    attrs.set(key, decodeHtmlEntities(rawVal));
  }
  return attrs;
};

const parseHtmlTree = (html: string): HtmlElement => {
  const root: HtmlElement = {
    type: "element",
    tag: "#document",
    attrs: new Map(),
    children: [],
    parent: null,
  };
  let current: HtmlElement = root;
  let pos = 0;

  while (pos < html.length) {
    const lt = html.indexOf("<", pos);
    if (lt === -1) {
      const text = decodeHtmlEntities(html.slice(pos));
      if (text.length > 0) {
        current.children.push({ type: "text", text, parent: current });
      }
      break;
    }

    if (lt > pos) {
      const text = decodeHtmlEntities(html.slice(pos, lt));
      if (text.length > 0) {
        current.children.push({ type: "text", text, parent: current });
      }
    }

    // Comment <!-- ... -->
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      pos = end === -1 ? html.length : end + 3;
      continue;
    }

    // Doctype / PI <! ... > or <? ... >
    if (html[lt + 1] === "!" || html[lt + 1] === "?") {
      const end = html.indexOf(">", lt + 2);
      pos = end === -1 ? html.length : end + 1;
      continue;
    }

    // Closing tag </tag>
    if (html[lt + 1] === "/") {
      const end = html.indexOf(">", lt + 2);
      if (end === -1) break;
      const closeTag = html
        .slice(lt + 2, end)
        .trim()
        .toLowerCase();
      let cursor: HtmlElement | null = current;
      while (cursor !== null && cursor.tag !== "#document") {
        if (cursor.tag === closeTag) {
          current = cursor.parent ?? root;
          break;
        }
        cursor = cursor.parent;
      }
      pos = end + 1;
      continue;
    }

    // Opening tag <tag ...>
    let gt = lt + 1;
    let quote: string | null = null;
    while (gt < html.length) {
      const ch = html[gt]!;
      if (quote !== null) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === ">") {
        break;
      }
      gt += 1;
    }
    if (gt >= html.length) break;

    const tagContent = html.slice(lt + 1, gt).trim();
    const selfClosing = tagContent.endsWith("/");
    const cleanContent = selfClosing
      ? tagContent.slice(0, -1).trim()
      : tagContent;
    const spaceIdx = cleanContent.search(/\s/);
    const tag = (
      spaceIdx === -1 ? cleanContent : cleanContent.slice(0, spaceIdx)
    ).toLowerCase();
    const attrRaw = spaceIdx === -1 ? "" : cleanContent.slice(spaceIdx + 1);

    if (!/^[a-z][a-z0-9-]*$/.test(tag)) {
      pos = gt + 1;
      continue;
    }

    const elem: HtmlElement = {
      type: "element",
      tag,
      attrs: parseAttributes(attrRaw),
      children: [],
      parent: current,
    };
    current.children.push(elem);
    pos = gt + 1;

    if (tag === "script" || tag === "style" || tag === "textarea") {
      const closeRe = new RegExp(`</${tag}\\s*>`, "i");
      const rest = html.slice(pos);
      const closeMatch = closeRe.exec(rest);
      if (closeMatch !== null) {
        const inner = rest.slice(0, closeMatch.index);
        if (inner.length > 0) {
          elem.children.push({
            type: "text",
            text: tag === "textarea" ? decodeHtmlEntities(inner) : inner,
            parent: elem,
          });
        }
        pos += closeMatch.index + closeMatch[0].length;
        continue;
      }
    }

    if (!selfClosing && !VOID_TAGS.has(tag)) {
      current = elem;
    }
  }

  return root;
};

const visibleText = (node: HtmlNode): string => {
  const parts: Array<string> = [];
  const walk = (n: HtmlNode): void => {
    if (n.type === "text") {
      parts.push(n.text);
      return;
    }
    if (
      n.tag === "script" ||
      n.tag === "style" ||
      n.tag === "template" ||
      n.tag === "input" ||
      n.tag === "select" ||
      n.tag === "textarea" ||
      n.tag === "button"
    ) {
      return;
    }
    if (n.tag === "img") {
      const alt = n.attrs.get("alt");
      if (alt) parts.push(alt);
      return;
    }
    for (const child of n.children) {
      walk(child);
    }
  };
  walk(node);
  return parts.join(" ").replace(/\s+/g, " ").trim();
};

const rawTextContent = (node: HtmlElement): string =>
  node.children
    .map((c) => (c.type === "text" ? c.text : rawTextContent(c)))
    .join("");

const findFirstForm = (node: HtmlElement): HtmlElement | null => {
  if (node.tag === "form") return node;
  for (const child of node.children) {
    if (child.type === "element") {
      const found = findFirstForm(child);
      if (found !== null) return found;
    }
  }
  return null;
};

const collectLabelsByFor = (
  node: HtmlElement,
  out: Map<string, HtmlElement>,
): void => {
  if (node.tag === "label") {
    const forId = node.attrs.get("for");
    if (forId && !out.has(forId)) {
      out.set(forId, node);
    }
  }
  for (const child of node.children) {
    if (child.type === "element") {
      collectLabelsByFor(child, out);
    }
  }
};

const containsControl = (node: HtmlNode): boolean => {
  if (node.type === "text") return false;
  if (
    node.tag === "input" ||
    node.tag === "select" ||
    node.tag === "textarea"
  ) {
    return true;
  }
  return node.children.some(containsControl);
};

const findFieldsetLegend = (node: HtmlElement): string => {
  let cursor = node.parent;
  while (cursor !== null) {
    if (cursor.tag === "fieldset") {
      for (const child of cursor.children) {
        if (child.type === "element" && child.tag === "legend") {
          const text = visibleText(child);
          if (text.length > 0) return text;
        }
      }
    }
    cursor = cursor.parent;
  }
  return "";
};

const findPreviousPromptText = (node: HtmlElement): string => {
  let current: HtmlElement | null = node;
  while (current !== null && current.parent !== null) {
    if (current.parent.tag === "label") {
      current = current.parent;
      continue;
    }
    const siblings = current.parent.children;
    const idx = siblings.indexOf(current);
    for (let i = idx - 1; i >= 0; i--) {
      const sib = siblings[i]!;
      if (containsControl(sib)) continue;
      const t = visibleText(sib);
      if (t.length > 0) return t;
    }
    current = current.parent;
    if (current.tag === "form") break;
  }
  return "";
};

const findControlLabel = (
  node: HtmlElement,
  labels: ReadonlyMap<string, HtmlElement>,
): string => {
  const id = node.attrs.get("id");
  if (id) {
    const byFor = labels.get(id);
    if (byFor) {
      const t = visibleText(byFor);
      if (t.length > 0) return t;
    }
  }
  let cursor = node.parent;
  while (cursor !== null) {
    if (cursor.tag === "label") {
      const t = visibleText(cursor);
      if (t.length > 0) return t;
    }
    cursor = cursor.parent;
  }
  const aria = (
    node.attrs.get("aria-label") ??
    node.attrs.get("title") ??
    ""
  ).trim();
  return aria;
};

const parseOptNumber = (raw: string | undefined): number | null => {
  if (raw === undefined || raw.trim().length === 0) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
};

const parseOptInt = (raw: string | undefined): number | null => {
  if (raw === undefined || raw.trim().length === 0) return null;
  const n = Number.parseInt(raw, 10);
  return Number.isInteger(n) && n >= 0 ? n : null;
};

/**
 * Parses an OMP `extension_ui_request(method: "form")` HTML `<form>` into
 * structured fields ready for step-by-step QQ Q&A.
 */
export const parseAskFormHtml = (
  html: string,
):
  | { readonly ok: true; readonly form: ParsedAskForm }
  | { readonly ok: false; readonly error: string } => {
  if (html.length === 0 || html.length > MAX_FORM_BYTES) {
    return { ok: false, error: "表单大小不受支持" };
  }

  const doc = parseHtmlTree(html);
  const root = findFirstForm(doc) ?? doc;
  const labels = new Map<string, HtmlElement>();
  collectLabelsByFor(root, labels);

  const hiddenData: Record<string, string> = {};
  interface MutableField {
    name: string;
    question: string;
    header: string;
    fieldType: FormFieldType;
    multi: boolean;
    options: Array<FormOption>;
    defaultSelected: Array<boolean>;
    optionCount: number;
    hasOther: boolean;
    required: boolean;
    placeholder: string;
    defaultValue: string;
    min: number | null;
    max: number | null;
    minLength: number | null;
    maxLength: number | null;
    pattern: string | null;
  }

  const fields: Array<MutableField> = [];
  const groupIndices = new Map<string, number>();
  let parseError: string | null = null;

  const walk = (node: HtmlElement): void => {
    if (parseError !== null) return;
    if (
      node.tag === "script" ||
      node.tag === "style" ||
      node.tag === "template"
    ) {
      return;
    }

    if (
      node.tag === "input" ||
      node.tag === "select" ||
      node.tag === "textarea"
    ) {
      const name = (node.attrs.get("name") ?? "").trim();
      if (name.length === 0) return;

      if (node.tag === "input") {
        const inputType = (node.attrs.get("type") ?? "text").toLowerCase();
        if (inputType === "password") {
          parseError = "安全策略禁止在聊天中收集密码输入，请在终端完成";
          return;
        }
        if (inputType === "hidden") {
          hiddenData[name] = node.attrs.get("value") ?? "";
          return;
        }
        if (
          inputType === "button" ||
          inputType === "submit" ||
          inputType === "reset" ||
          inputType === "file" ||
          inputType === "image"
        ) {
          return;
        }
        if (inputType === "radio" || inputType === "checkbox") {
          const key = `${inputType}\0${name}`;
          let idx = groupIndices.get(key);
          if (idx === undefined) {
            const legend = findFieldsetLegend(node);
            const question =
              legend ||
              findPreviousPromptText(node) ||
              name.replace(/[_-]+/g, " ");
            idx = fields.length;
            groupIndices.set(key, idx);
            fields.push({
              name,
              question,
              header: legend && legend !== question ? legend : "",
              fieldType: inputType,
              multi: inputType === "checkbox",
              options: [],
              defaultSelected: [],
              optionCount: 0,
              hasOther: false,
              required: node.attrs.has("required"),
              placeholder: "",
              defaultValue: "",
              min: null,
              max: null,
              minLength: null,
              maxLength: null,
              pattern: null,
            });
          }
          const field = fields[idx]!;
          field.required = field.required || node.attrs.has("required");
          field.optionCount += 1;
          const value = node.attrs.get("value") ?? "on";
          const label = findControlLabel(node, labels) || value;
          if (OTHER_LABEL_RE.test(label.trim())) {
            field.hasOther = true;
          }
          if (node.attrs.has("disabled")) return;
          field.options.push({ label, value });
          field.defaultSelected.push(node.attrs.has("checked"));
          return;
        }

        // Text / number / range / email / url / etc.
        const fieldType: FormFieldType =
          inputType === "number" ||
          inputType === "range" ||
          inputType === "email" ||
          inputType === "url"
            ? inputType
            : "text";
        const legend = findFieldsetLegend(node);
        const question =
          findControlLabel(node, labels) ||
          legend ||
          findPreviousPromptText(node) ||
          name.replace(/[_-]+/g, " ");
        fields.push({
          name,
          question,
          header: legend && legend !== question ? legend : "",
          fieldType,
          multi: false,
          options: [],
          defaultSelected: [],
          optionCount: 0,
          hasOther: false,
          required: node.attrs.has("required"),
          placeholder: node.attrs.get("placeholder") ?? "",
          defaultValue: node.attrs.get("value") ?? "",
          min: parseOptNumber(node.attrs.get("min")),
          max: parseOptNumber(node.attrs.get("max")),
          minLength: parseOptInt(node.attrs.get("minlength")),
          maxLength: parseOptInt(node.attrs.get("maxlength")),
          pattern: node.attrs.get("pattern") ?? null,
        });
        return;
      }

      if (node.tag === "select") {
        const multi = node.attrs.has("multiple");
        const legend = findFieldsetLegend(node);
        const question =
          findControlLabel(node, labels) ||
          legend ||
          findPreviousPromptText(node) ||
          name.replace(/[_-]+/g, " ");
        const field: MutableField = {
          name,
          question,
          header: legend && legend !== question ? legend : "",
          fieldType: "select",
          multi,
          options: [],
          defaultSelected: [],
          optionCount: 0,
          hasOther: false,
          required: node.attrs.has("required"),
          placeholder: "",
          defaultValue: "",
          min: null,
          max: null,
          minLength: null,
          maxLength: null,
          pattern: null,
        };
        let anySelected = false;
        const walkOptions = (
          parent: HtmlElement,
          groupDisabled: boolean,
        ): void => {
          for (const child of parent.children) {
            if (child.type !== "element") continue;
            if (child.tag === "optgroup") {
              walkOptions(child, groupDisabled || child.attrs.has("disabled"));
            } else if (child.tag === "option") {
              field.optionCount += 1;
              const isSelected = child.attrs.has("selected");
              anySelected = anySelected || isSelected;
              if (groupDisabled || child.attrs.has("disabled")) continue;
              const label = visibleText(child);
              if (label.length === 0) continue;
              const value = child.attrs.get("value") ?? label;
              field.options.push({ label, value });
              field.defaultSelected.push(isSelected);
            }
          }
        };
        walkOptions(node, false);
        if (!multi && !anySelected && field.defaultSelected.length > 0) {
          field.defaultSelected[0] = true;
        }
        fields.push(field);
        return;
      }

      if (node.tag === "textarea") {
        const legend = findFieldsetLegend(node);
        const question =
          findControlLabel(node, labels) ||
          legend ||
          findPreviousPromptText(node) ||
          name.replace(/[_-]+/g, " ");
        const rawVal = rawTextContent(node).replace(/^\r?\n/, "");
        fields.push({
          name,
          question,
          header: legend && legend !== question ? legend : "",
          fieldType: "textarea",
          multi: false,
          options: [],
          defaultSelected: [],
          optionCount: 0,
          hasOther: false,
          required: node.attrs.has("required"),
          placeholder: node.attrs.get("placeholder") ?? "",
          defaultValue: rawVal,
          min: null,
          max: null,
          minLength: parseOptInt(node.attrs.get("minlength")),
          maxLength: parseOptInt(node.attrs.get("maxlength")),
          pattern: node.attrs.get("pattern") ?? null,
        });
        return;
      }
    }

    for (const child of node.children) {
      if (child.type === "element") {
        walk(child);
      }
    }
  };

  walk(root);

  if (parseError !== null) {
    return { ok: false, error: parseError };
  }
  if (fields.length === 0) {
    return { ok: false, error: "表单中不包含可回答字段" };
  }
  if (fields.length > MAX_FORM_FIELDS) {
    return { ok: false, error: "表单字段数量超出上限" };
  }

  const parsedFields: Array<ParsedFormField> = [];
  for (const f of fields) {
    if (f.options.length > MAX_FORM_OPTIONS) {
      return { ok: false, error: `字段 ${f.name} 选项过多` };
    }
    if (
      (f.fieldType === "radio" ||
        f.fieldType === "checkbox" ||
        f.fieldType === "select") &&
      f.options.length === 0
    ) {
      return { ok: false, error: `选择字段 ${f.name} 没有可用选项` };
    }
    const allowOther =
      (f.fieldType === "radio" || f.fieldType === "checkbox") &&
      f.options.length > 1 &&
      !f.hasOther;

    parsedFields.push({
      name: f.name,
      question: f.question,
      header: f.header,
      fieldType: f.fieldType,
      multi: f.multi,
      options: f.options,
      defaultSelected: f.defaultSelected,
      allowOther,
      required: f.required,
      placeholder: f.placeholder,
      defaultValue: f.defaultValue,
      min: f.min,
      max: f.max,
      minLength: f.minLength,
      maxLength: f.maxLength,
      pattern: f.pattern,
    });
  }

  return {
    ok: true,
    form: { fields: parsedFields, hiddenData },
  };
};

// ── Interactive Dialog State Machine ──

export type DialogPromptView = {
  readonly content: string;
  readonly keyboard: InlineKeyboard | null;
};

export type DialogInputOutcome =
  | { readonly _tag: "Prompt"; readonly view: DialogPromptView }
  | {
      readonly _tag: "Complete";
      readonly response: Record<string, unknown>;
      readonly summary: string;
    };

export interface DialogSession {
  readonly requestId: string;
  readonly shortId: string;
  readonly ownerSenderId: string;
  readonly method: "form" | "confirm" | "select" | "input" | "editor";
  renderCurrent(): DialogPromptView;
  handleText(raw: string): DialogInputOutcome;
  handleButton(buttonData: string): DialogInputOutcome | null;
}

const isCancelText = (raw: string): boolean => {
  const lower = raw.trim().toLowerCase();
  return (
    lower === "/cancel" ||
    lower === "cancel" ||
    lower === "取消" ||
    lower === "放弃"
  );
};

const isSkipText = (raw: string): boolean => {
  const lower = raw.trim().toLowerCase();
  return (
    lower === "skip" ||
    lower === "/skip" ||
    lower === "跳过" ||
    lower === "默认"
  );
};

const validateTextField = (
  field: ParsedFormField,
  raw: string,
):
  | { readonly ok: true; readonly value: string | number }
  | { readonly ok: false; readonly error: string } => {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    if (field.required) {
      return {
        ok: false,
        error: "该字段为必填项，请输入有效内容（或发送 `/cancel` 取消）。",
      };
    }
    return { ok: true, value: "" };
  }

  if (field.fieldType === "number" || field.fieldType === "range") {
    const n = Number(trimmed);
    if (!Number.isFinite(n)) {
      return { ok: false, error: "请输入合法数字。" };
    }
    if (field.min !== null && n < field.min) {
      return { ok: false, error: `数值不能小于 ${field.min}。` };
    }
    if (field.max !== null && n > field.max) {
      return { ok: false, error: `数值不能大于 ${field.max}。` };
    }
    return { ok: true, value: n };
  }

  if (field.minLength !== null && raw.length < field.minLength) {
    return { ok: false, error: `内容长度不能少于 ${field.minLength} 个字符。` };
  }
  if (field.maxLength !== null && raw.length > field.maxLength) {
    return { ok: false, error: `内容长度不能超过 ${field.maxLength} 个字符。` };
  }
  if (
    field.fieldType === "email" &&
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)
  ) {
    return { ok: false, error: "请输入合法的邮箱地址。" };
  }
  if (field.fieldType === "url") {
    try {
      new URL(trimmed);
    } catch {
      return { ok: false, error: "请输入合法的 URL（如 https://...）。" };
    }
  }
  if (field.pattern !== null && field.pattern.length > 0) {
    try {
      const re = new RegExp(`^(?:${field.pattern})$`);
      if (!re.test(raw)) {
        return {
          ok: false,
          error: `输入不符合格式要求（pattern: \`${field.pattern}\`）。`,
        };
      }
    } catch {
      // OMP spec: invalid pattern is ignored
    }
  }

  return { ok: true, value: raw };
};

export const createFormDialog = (
  requestId: string,
  shortId: string,
  ownerSenderId: string,
  form: ParsedAskForm,
): DialogSession => {
  let stepIndex = 0;
  const collected: Record<string, string | number | Array<string>> = {
    ...form.hiddenData,
  };

  const renderField = (errorHint?: string): DialogPromptView => {
    const field = form.fields[stepIndex]!;
    const total = form.fields.length;
    const progress = total > 1 ? ` [${stepIndex + 1}/${total}]` : "";
    const lines: Array<string> = [`❓ **需要你的确认${progress}**`];
    if (errorHint) {
      lines.push("", `⚠️ ${errorHint}`);
    }
    lines.push("", `**${field.question}**`);

    const isChoice =
      field.fieldType === "radio" ||
      field.fieldType === "checkbox" ||
      field.fieldType === "select";

    const optionButtons: Array<ChoiceButtonSpec> = [];
    const controlButtons: Array<ChoiceButtonSpec> = [];

    if (isChoice) {
      lines.push("");
      field.options.forEach((opt, i) => {
        const isDef = field.defaultSelected[i] === true;
        const mark = isDef ? " *(默认)*" : "";
        const desc = opt.description ? ` — ${opt.description}` : "";
        lines.push(`${i + 1}. ${opt.label}${mark}${desc}`);
        if (!field.multi) {
          optionButtons.push({
            id: `o${i}`,
            label: `${i + 1}. ${opt.label}`,
            visitedLabel: `✓ ${opt.label}`,
            data: `ui:${shortId}:${stepIndex}:opt:${i}`,
            style: isDef ? 1 : 0,
          });
        }
      });

      lines.push("");
      if (field.multi) {
        const otherTip = field.allowOther ? "，或直接输入自定义文本" : "";
        lines.push(
          `请回复编号（多选用逗号分隔，如 \`1,3\`）${otherTip}；回复 \`跳过\` 使用默认，\`/cancel\` 取消。`,
        );
      } else {
        const otherTip = field.allowOther ? "，或直接输入自定义文本" : "";
        lines.push(
          `请点击按钮或回复编号 \`1-${field.options.length}\`${otherTip}；回复 \`/cancel\` 取消。`,
        );
      }
    } else {
      const hints: Array<string> = [];
      if (field.placeholder) hints.push(`示例：${field.placeholder}`);
      if (field.defaultValue) hints.push(`默认：\`${field.defaultValue}\``);
      if (field.min !== null || field.max !== null) {
        hints.push(`范围：${field.min ?? "-∞"} ~ ${field.max ?? "+∞"}`);
      }
      if (!field.required) hints.push("选填（回复 `跳过` 使用默认/留空）");
      if (hints.length > 0) {
        lines.push("", hints.join(" | "));
      }
      lines.push("", "请直接回复内容，或回复 `/cancel` 取消。");
    }

    const canSkip =
      !field.required ||
      field.defaultSelected.some(Boolean) ||
      field.defaultValue.length > 0;
    if (canSkip) {
      controlButtons.push({
        id: "skip",
        label: "跳过 / 默认",
        visitedLabel: "已跳过",
        data: `ui:${shortId}:${stepIndex}:skip`,
        style: 0,
      });
    }
    controlButtons.push({
      id: "cancel",
      label: "✗ 取消",
      visitedLabel: "已取消",
      data: `ui:${shortId}:${stepIndex}:cancel`,
      style: 0,
    });

    const keyboard = buildInlineKeyboard(
      `dlg_${shortId}_${stepIndex}`,
      optionButtons,
      controlButtons,
    );

    return { content: lines.join("\n"), keyboard };
  };

  const advanceOrFinish = (): DialogInputOutcome => {
    stepIndex += 1;
    if (stepIndex < form.fields.length) {
      return { _tag: "Prompt", view: renderField() };
    }
    return {
      _tag: "Complete",
      response: {
        type: "extension_ui_response",
        id: requestId,
        data: collected,
      },
      summary: "✅ 已提交表单回答，继续执行中…",
    };
  };

  const applySkip = (): DialogInputOutcome => {
    const field = form.fields[stepIndex]!;
    const isChoice =
      field.fieldType === "radio" ||
      field.fieldType === "checkbox" ||
      field.fieldType === "select";

    if (isChoice) {
      const defaults = field.options
        .filter((_, idx) => field.defaultSelected[idx] === true)
        .map((o) => o.value);
      if (field.required && defaults.length === 0) {
        return {
          _tag: "Prompt",
          view: renderField("该题为必选项且没有默认值，请选择一个选项。"),
        };
      }
      if (field.multi && field.options.length > 1) {
        collected[field.name] = defaults;
      } else if (defaults[0] !== undefined) {
        collected[field.name] = defaults[0];
      }
      return advanceOrFinish();
    }

    if (field.defaultValue.length > 0) {
      const validated = validateTextField(field, field.defaultValue);
      if (validated.ok) {
        collected[field.name] = validated.value;
        return advanceOrFinish();
      }
    }
    if (field.required) {
      return {
        _tag: "Prompt",
        view: renderField("该字段为必填项且无默认值，请输入内容。"),
      };
    }
    collected[field.name] = "";
    return advanceOrFinish();
  };

  const handleText = (raw: string): DialogInputOutcome => {
    if (isCancelText(raw)) {
      return {
        _tag: "Complete",
        response: {
          type: "extension_ui_response",
          id: requestId,
          cancelled: true,
        },
        summary: "已取消交互问答。",
      };
    }
    if (isSkipText(raw)) {
      return applySkip();
    }

    const field = form.fields[stepIndex]!;
    const trimmed = raw.trim();
    const isChoice =
      field.fieldType === "radio" ||
      field.fieldType === "checkbox" ||
      field.fieldType === "select";

    if (isChoice) {
      if (field.multi) {
        const lower = trimmed.toLowerCase();
        if (lower === "none" || lower === "无" || lower === "0") {
          if (field.required) {
            return {
              _tag: "Prompt",
              view: renderField("该多选题至少需选择一项。"),
            };
          }
          if (field.options.length > 1) {
            collected[field.name] = [];
          }
          return advanceOrFinish();
        }

        const tokens = trimmed
          .split(/[,，、\s]+/)
          .map((t) => t.trim())
          .filter((t) => t.length > 0);
        const chosen: Array<string> = [];
        let allMatchedNumbersOrLabels = tokens.length > 0;
        for (const tok of tokens) {
          const num = Number.parseInt(tok, 10);
          if (/^\d+$/.test(tok) && num >= 1 && num <= field.options.length) {
            const val = field.options[num - 1]!.value;
            if (!chosen.includes(val)) chosen.push(val);
            continue;
          }
          const byLabel = field.options.find(
            (o) =>
              o.label.toLowerCase() === tok.toLowerCase() ||
              o.value.toLowerCase() === tok.toLowerCase(),
          );
          if (byLabel !== undefined) {
            if (!chosen.includes(byLabel.value)) chosen.push(byLabel.value);
            continue;
          }
          allMatchedNumbersOrLabels = false;
          break;
        }

        if (allMatchedNumbersOrLabels && chosen.length > 0) {
          if (field.options.length > 1) {
            collected[field.name] = chosen;
          } else {
            collected[field.name] = chosen[0]!;
          }
          return advanceOrFinish();
        }

        if (field.allowOther && trimmed.length > 0) {
          collected[field.name] = [trimmed];
          return advanceOrFinish();
        }

        return {
          _tag: "Prompt",
          view: renderField(
            `无效选择，请回复 \`1-${field.options.length}\`（多选用逗号分隔）。`,
          ),
        };
      }

      // Single-choice radio / select
      const num = Number.parseInt(trimmed, 10);
      if (/^\d+$/.test(trimmed) && num >= 1 && num <= field.options.length) {
        collected[field.name] = field.options[num - 1]!.value;
        return advanceOrFinish();
      }
      const byLabel = field.options.find(
        (o) =>
          o.label.toLowerCase() === trimmed.toLowerCase() ||
          o.value.toLowerCase() === trimmed.toLowerCase(),
      );
      if (byLabel !== undefined) {
        collected[field.name] = byLabel.value;
        return advanceOrFinish();
      }
      if (field.allowOther && trimmed.length > 0) {
        collected[field.name] = trimmed;
        return advanceOrFinish();
      }
      return {
        _tag: "Prompt",
        view: renderField(`请输入 \`1-${field.options.length}\` 对应的编号。`),
      };
    }

    const validated = validateTextField(field, raw);
    if (!validated.ok) {
      return { _tag: "Prompt", view: renderField(validated.error) };
    }
    collected[field.name] = validated.value;
    return advanceOrFinish();
  };

  const handleButton = (buttonData: string): DialogInputOutcome | null => {
    const prefix = `ui:${shortId}:${stepIndex}:`;
    if (!buttonData.startsWith(prefix)) {
      return null;
    }
    const action = buttonData.slice(prefix.length);
    if (action === "cancel") {
      return handleText("/cancel");
    }
    if (action === "skip") {
      return applySkip();
    }
    if (action.startsWith("opt:")) {
      const idx = Number.parseInt(action.slice(4), 10);
      const field = form.fields[stepIndex]!;
      if (Number.isInteger(idx) && idx >= 0 && idx < field.options.length) {
        collected[field.name] = field.options[idx]!.value;
        return advanceOrFinish();
      }
    }
    return null;
  };

  return {
    requestId,
    shortId,
    ownerSenderId,
    method: "form",
    renderCurrent: () => renderField(),
    handleText,
    handleButton,
  };
};

export const createConfirmDialog = (
  requestId: string,
  shortId: string,
  ownerSenderId: string,
  title: string,
  message: string,
): DialogSession => {
  const render = (errorHint?: string): DialogPromptView => {
    const lines = [`❓ **${title || "确认操作"}**`];
    if (errorHint) lines.push("", `⚠️ ${errorHint}`);
    if (message.trim().length > 0) lines.push("", message.trim());
    lines.push("", "请点击按钮或回复 `y`（确认）/ `n`（取消）。");
    const keyboard = buildInlineKeyboard(`dlg_${shortId}`, [
      {
        id: "yes",
        label: "✓ 确认",
        visitedLabel: "已确认",
        data: `ui:${shortId}:yes`,
        style: 1,
      },
      {
        id: "no",
        label: "✗ 取消",
        visitedLabel: "已取消",
        data: `ui:${shortId}:no`,
        style: 0,
      },
    ]);
    return { content: lines.join("\n"), keyboard };
  };

  const complete = (confirmed: boolean): DialogInputOutcome => ({
    _tag: "Complete",
    response: {
      type: "extension_ui_response",
      id: requestId,
      confirmed,
    },
    summary: confirmed ? "✅ 已确认，继续执行中…" : "已拒绝/取消。",
  });

  const handleText = (raw: string): DialogInputOutcome => {
    const lower = raw.trim().toLowerCase();
    if (
      lower === "y" ||
      lower === "yes" ||
      lower === "1" ||
      lower === "是" ||
      lower === "确认" ||
      lower === "同意"
    ) {
      return complete(true);
    }
    if (
      lower === "n" ||
      lower === "no" ||
      lower === "2" ||
      lower === "否" ||
      lower === "拒绝" ||
      isCancelText(raw)
    ) {
      return complete(false);
    }
    return { _tag: "Prompt", view: render("请回复 `y` 或 `n`。") };
  };

  const handleButton = (buttonData: string): DialogInputOutcome | null => {
    if (buttonData === `ui:${shortId}:yes`) return complete(true);
    if (buttonData === `ui:${shortId}:no`) return complete(false);
    return null;
  };

  return {
    requestId,
    shortId,
    ownerSenderId,
    method: "confirm",
    renderCurrent: () => render(),
    handleText,
    handleButton,
  };
};

export const createSelectDialog = (
  requestId: string,
  shortId: string,
  ownerSenderId: string,
  title: string,
  options: ReadonlyArray<string>,
  optionDetails?: ReadonlyArray<{ readonly description?: string }>,
): DialogSession => {
  const render = (errorHint?: string): DialogPromptView => {
    const lines = [`❓ **${title || "请选择"}**`];
    if (errorHint) lines.push("", `⚠️ ${errorHint}`);
    lines.push("");
    const buttons: Array<ChoiceButtonSpec> = [];
    options.forEach((opt, i) => {
      const desc = optionDetails?.[i]?.description;
      lines.push(`${i + 1}. ${opt}${desc ? ` — ${desc}` : ""}`);
      buttons.push({
        id: `s${i}`,
        label: `${i + 1}. ${opt}`,
        visitedLabel: `✓ ${opt}`,
        data: `ui:${shortId}:opt:${i}`,
        style: i === 0 ? 1 : 0,
      });
    });
    lines.push(
      "",
      `请点击按钮或回复编号 \`1-${options.length}\`，回复 \`/cancel\` 取消。`,
    );
    const keyboard = buildInlineKeyboard(`dlg_${shortId}`, buttons, [
      {
        id: "cancel",
        label: "✗ 取消",
        visitedLabel: "已取消",
        data: `ui:${shortId}:cancel`,
        style: 0,
      },
    ]);
    return { content: lines.join("\n"), keyboard };
  };

  const pick = (value: string): DialogInputOutcome => ({
    _tag: "Complete",
    response: {
      type: "extension_ui_response",
      id: requestId,
      value,
    },
    summary: `✅ 已选择：${value}`,
  });

  const cancel = (): DialogInputOutcome => ({
    _tag: "Complete",
    response: {
      type: "extension_ui_response",
      id: requestId,
      cancelled: true,
    },
    summary: "已取消选择。",
  });

  const handleText = (raw: string): DialogInputOutcome => {
    if (isCancelText(raw)) return cancel();
    const trimmed = raw.trim();
    const num = Number.parseInt(trimmed, 10);
    if (/^\d+$/.test(trimmed) && num >= 1 && num <= options.length) {
      return pick(options[num - 1]!);
    }
    const exact = options.find(
      (o) => o.toLowerCase() === trimmed.toLowerCase(),
    );
    if (exact !== undefined) return pick(exact);
    return {
      _tag: "Prompt",
      view: render(`无效选项，请回复 \`1-${options.length}\`。`),
    };
  };

  const handleButton = (buttonData: string): DialogInputOutcome | null => {
    if (buttonData === `ui:${shortId}:cancel`) return cancel();
    const prefix = `ui:${shortId}:opt:`;
    if (buttonData.startsWith(prefix)) {
      const idx = Number.parseInt(buttonData.slice(prefix.length), 10);
      if (Number.isInteger(idx) && idx >= 0 && idx < options.length) {
        return pick(options[idx]!);
      }
    }
    return null;
  };

  return {
    requestId,
    shortId,
    ownerSenderId,
    method: "select",
    renderCurrent: () => render(),
    handleText,
    handleButton,
  };
};

export const createTextDialog = (
  requestId: string,
  shortId: string,
  ownerSenderId: string,
  method: "input" | "editor",
  title: string,
  placeholder?: string,
): DialogSession => {
  const render = (): DialogPromptView => {
    const lines = [`✏️ **${title || "请输入内容"}**`];
    if (placeholder) lines.push("", `提示：${placeholder}`);
    lines.push("", "请直接回复输入内容，或点击/回复 `/cancel` 取消。");
    const keyboard = buildInlineKeyboard(
      `dlg_${shortId}`,
      [],
      [
        {
          id: "cancel",
          label: "✗ 取消",
          visitedLabel: "已取消",
          data: `ui:${shortId}:cancel`,
          style: 0,
        },
      ],
    );
    return { content: lines.join("\n"), keyboard };
  };

  const cancel = (): DialogInputOutcome => ({
    _tag: "Complete",
    response: {
      type: "extension_ui_response",
      id: requestId,
      cancelled: true,
    },
    summary: "已取消输入。",
  });

  return {
    requestId,
    shortId,
    ownerSenderId,
    method,
    renderCurrent: render,
    handleText: (raw) => {
      if (isCancelText(raw)) return cancel();
      return {
        _tag: "Complete",
        response: {
          type: "extension_ui_response",
          id: requestId,
          value: raw,
        },
        summary: "✅ 已提交输入内容。",
      };
    },
    handleButton: (buttonData) =>
      buttonData === `ui:${shortId}:cancel` ? cancel() : null,
  };
};
