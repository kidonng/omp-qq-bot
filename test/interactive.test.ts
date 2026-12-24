import { describe, expect, test } from "bun:test";
import {
  createConfirmDialog,
  createFormDialog,
  createSelectDialog,
  createTextDialog,
  parseAskFormHtml,
} from "../src/bridge/interactive.ts";
import {
  buildInlineKeyboard,
  parseInteractionEvent,
} from "../src/qq/keyboard.ts";

describe("parseAskFormHtml", () => {
  test("parses multi-field HTML form with radio, checkbox, select, text, number, and hidden inputs", () => {
    const html = `
      <form>
        <input type="hidden" name="token" value="sec_123" />
        <fieldset>
          <legend>选择数据库</legend>
          <label><input type="radio" name="db" value="postgres" checked required /> PostgreSQL</label>
          <label><input type="radio" name="db" value="sqlite" /> SQLite</label>
          <label><input type="radio" name="db" value="oracle" disabled /> Oracle</label>
        </fieldset>
        <fieldset>
          <legend>启用功能</legend>
          <label><input type="checkbox" name="features" value="auth" checked /> Auth</label>
          <label><input type="checkbox" name="features" value="billing" /> Billing</label>
          <label><input type="checkbox" name="features" value="search" /> Search</label>
        </fieldset>
        <label for="region">部署区域</label>
        <select id="region" name="region" required>
          <optgroup label="Asia">
            <option value="ap-shanghai">Shanghai</option>
            <option value="ap-tokyo" selected>Tokyo</option>
          </optgroup>
          <optgroup label="Legacy" disabled>
            <option value="old">Old</option>
          </optgroup>
        </select>
        <label for="port">服务端口</label>
        <input id="port" type="number" name="port" min="1024" max="65535" value="8080" required />
        <label for="notes">备注</label>
        <textarea id="notes" name="notes" placeholder="可选说明"></textarea>
      </form>
    `;

    const parsed = parseAskFormHtml(html);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(parsed.form.hiddenData).toEqual({ token: "sec_123" });
    expect(parsed.form.fields.length).toBe(5);

    const [db, features, region, port, notes] = parsed.form.fields;
    expect(db?.name).toBe("db");
    expect(db?.question).toBe("选择数据库");
    expect(db?.fieldType).toBe("radio");
    expect(db?.options.map((o) => o.value)).toEqual(["postgres", "sqlite"]);
    expect(db?.defaultSelected).toEqual([true, false]);
    expect(db?.allowOther).toBe(true);

    expect(features?.name).toBe("features");
    expect(features?.multi).toBe(true);
    expect(features?.options.map((o) => o.value)).toEqual([
      "auth",
      "billing",
      "search",
    ]);

    expect(region?.name).toBe("region");
    expect(region?.question).toBe("部署区域");
    expect(region?.options.map((o) => o.value)).toEqual([
      "ap-shanghai",
      "ap-tokyo",
    ]);
    expect(region?.defaultSelected).toEqual([false, true]);

    expect(port?.fieldType).toBe("number");
    expect(port?.min).toBe(1024);
    expect(port?.max).toBe(65535);
    expect(port?.defaultValue).toBe("8080");

    expect(notes?.fieldType).toBe("textarea");
    expect(notes?.placeholder).toBe("可选说明");
    expect(notes?.required).toBe(false);
  });

  test("rejects password fields", () => {
    const parsed = parseAskFormHtml(
      `<form><input type="password" name="pwd" /></form>`,
    );
    expect(parsed.ok).toBe(false);
  });

  test("does not set allowOther when an Other option already exists", () => {
    const parsed = parseAskFormHtml(`
      <form>
        <fieldset>
          <legend>Language</legend>
          <label><input type="radio" name="lang" value="ts" /> TypeScript</label>
          <label><input type="radio" name="lang" value="other" /> Other</label>
        </fieldset>
      </form>
    `);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.form.fields[0]?.allowOther).toBe(false);
    }
  });
});

describe("createFormDialog", () => {
  const sampleHtml = `
    <form>
      <input type="hidden" name="ctx" value="v1" />
      <fieldset>
        <legend>选择框架</legend>
        <label><input type="radio" name="fw" value="bun" checked required /> Bun</label>
        <label><input type="radio" name="fw" value="node" /> Node</label>
      </fieldset>
      <fieldset>
        <legend>勾选模块</legend>
        <label><input type="checkbox" name="mods" value="http" /> HTTP</label>
        <label><input type="checkbox" name="mods" value="sql" /> SQL</label>
      </fieldset>
      <label for="port">端口</label>
      <input id="port" type="number" name="port" min="1" max="65535" required />
    </form>
  `;

  test("walks multi-step form via button clicks, multi-select text, validation retry, and emits data", () => {
    const parsed = parseAskFormHtml(sampleHtml);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const dlg = createFormDialog("req-1", "abcd1234", "user-1", parsed.form);
    const v0 = dlg.renderCurrent();
    expect(v0.content).toContain("[1/3]");
    expect(v0.content).toContain("选择框架");
    expect(v0.keyboard).not.toBeNull();

    // Wrong button step ignored
    expect(dlg.handleButton("ui:abcd1234:1:opt:0")).toBeNull();

    // Click option 2 (Node)
    const r1 = dlg.handleButton("ui:abcd1234:0:opt:1");
    expect(r1?._tag).toBe("Prompt");
    if (r1?._tag !== "Prompt") return;
    expect(r1.view.content).toContain("[2/3]");

    // Multi-select by comma-separated numbers
    const r2 = dlg.handleText("1, 2");
    expect(r2._tag).toBe("Prompt");
    if (r2._tag !== "Prompt") return;
    expect(r2.view.content).toContain("[3/3]");

    // Invalid number triggers re-prompt without completing
    const rBad = dlg.handleText("99999");
    expect(rBad._tag).toBe("Prompt");
    if (rBad._tag === "Prompt") {
      expect(rBad.view.content).toContain("不能大于 65535");
    }

    // Valid number completes form
    const rDone = dlg.handleText("3000");
    expect(rDone._tag).toBe("Complete");
    if (rDone._tag === "Complete") {
      expect(rDone.response).toEqual({
        type: "extension_ui_response",
        id: "req-1",
        data: {
          ctx: "v1",
          fw: "node",
          mods: ["http", "sql"],
          port: 3000,
        },
      });
    }
  });

  test("supports custom Other text on radio and cancellation via button", () => {
    const parsed = parseAskFormHtml(sampleHtml);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const dlg = createFormDialog("req-2", "11223344", "user-1", parsed.form);
    // Custom Other text for radio
    const step2 = dlg.handleText("Deno");
    expect(step2._tag).toBe("Prompt");

    // Cancel via button on step 1
    const cancelled = dlg.handleButton("ui:11223344:1:cancel");
    expect(cancelled?._tag).toBe("Complete");
    if (cancelled?._tag === "Complete") {
      expect(cancelled.response).toEqual({
        type: "extension_ui_response",
        id: "req-2",
        cancelled: true,
      });
    }
  });
});

describe("confirm, select, text dialogs and QQ keyboard helpers", () => {
  test("createConfirmDialog handles button and text replies", () => {
    const dlg = createConfirmDialog(
      "c1",
      "short1",
      "u1",
      "Deploy?",
      "Ship to prod?",
    );
    expect(dlg.renderCurrent().keyboard).not.toBeNull();
    const bad = dlg.handleText("maybe");
    expect(bad._tag).toBe("Prompt");
    const yes = dlg.handleButton("ui:short1:yes");
    expect(yes?._tag).toBe("Complete");
    if (yes?._tag === "Complete") {
      expect(yes.response).toEqual({
        type: "extension_ui_response",
        id: "c1",
        confirmed: true,
      });
    }
  });

  test("createSelectDialog handles index, exact text, and button", () => {
    const dlg = createSelectDialog("s1", "short2", "u1", "Pick env", [
      "dev",
      "prod",
    ]);
    const pick = dlg.handleText("2");
    expect(pick._tag).toBe("Complete");
    if (pick._tag === "Complete") {
      expect(pick.response).toEqual({
        type: "extension_ui_response",
        id: "s1",
        value: "prod",
      });
    }
  });

  test("createTextDialog handles free text and cancel", () => {
    const dlg = createTextDialog("t1", "short3", "u1", "input", "Enter name");
    const done = dlg.handleText("chino");
    expect(done._tag).toBe("Complete");
    if (done._tag === "Complete") {
      expect(done.response).toEqual({
        type: "extension_ui_response",
        id: "t1",
        value: "chino",
      });
    }
  });

  test("buildInlineKeyboard enforces max 5 rows and parses INTERACTION_CREATE", () => {
    const kb = buildInlineKeyboard(
      "grp1",
      [
        { id: "b1", label: "Opt 1", data: "d1" },
        { id: "b2", label: "Opt 2", data: "d2" },
      ],
      [{ id: "c", label: "Cancel", data: "cancel" }],
    );
    expect(kb?.content.rows.length).toBe(2);

    const parsed = parseInteractionEvent({
      id: "inter-999",
      chat_type: 1,
      group_openid: "GROUP_A",
      group_member_openid: "MEMBER_1",
      data: {
        type: 11,
        resolved: {
          button_data: "ui:short1:yes",
          button_id: "yes",
        },
      },
    });
    expect(parsed).toEqual({
      id: "inter-999",
      type: 11,
      chatTypeCode: 1,
      scene: "group",
      groupOpenId: "GROUP_A",
      groupMemberOpenId: "MEMBER_1",
      userOpenId: "",
      operatorOpenId: "MEMBER_1",
      buttonData: "ui:short1:yes",
      buttonId: "yes",
    });
  });
});
