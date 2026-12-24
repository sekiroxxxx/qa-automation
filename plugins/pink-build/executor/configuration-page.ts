export interface FormControl {
  type: string;
  disabled: boolean;
  value?: boolean | string;
  redacted?: boolean;
}

export interface FormField {
  key: string;
  label: string;
  visible: boolean;
  controls: FormControl[];
}

export interface FormView {
  state: "awaiting-dialog" | "loading-options" | "no-options" | "awaiting-fields" | "form";
  title: string;
  fields: FormField[];
  unkeyedFields: FormField[];
  alerts: Array<{ key: string; level: string; message: string }>;
  sections: Array<{ label: string; expanded: boolean | null }>;
  buttons: Array<{ label: string; disabled: boolean }>;
}

/** Reads displayed controls; validation/disabled build buttons do not make the page unloaded. */
export function readForm(document: Document): FormView {
  const close = document.querySelector<HTMLButtonElement>('button[aria-label="Close"]');
  const dialog = close?.parentElement?.parentElement;
  const empty: FormView = {
    state: "awaiting-dialog",
    title: "",
    fields: [],
    unkeyedFields: [],
    alerts: [],
    sections: [],
    buttons: [],
  };
  const visible = (element: HTMLElement) =>
    element.getClientRects().length > 0 &&
    document.defaultView!.getComputedStyle(element).visibility === "visible";
  const text = (element: Element | null | undefined) => element?.textContent?.trim() ?? "";
  const pages = dialog?.getClientRects().length
    ? []
    : [...document.querySelectorAll<HTMLElement>(".builder-application-page")].filter(visible);
  if (pages.length > 1) throw new Error("可见的 Builder 配置页不唯一");
  const page = pages[0];
  const modal = page ?? dialog;
  if (!modal?.getClientRects().length) return empty;
  const title = text(
    page
      ? page.querySelector(".builder-workflow-title strong")
      : close!.parentElement?.querySelector("span"),
  );
  const sensitive =
    /app[ _-]?(?:id|key)|token|password|secret|xxtea[ _-]?key|encryptKey|privatePemPath|context_signature|密码|密钥|秘钥/i;
  const secretValues: string[] = [];
  const controlSelector = 'input,select,[role="checkbox"],[role="combobox"]';
  // Native application fields can lack both legacy row markers.
  const protectedInputs = new Set<HTMLInputElement | HTMLTextAreaElement | HTMLButtonElement>();
  if (page) {
    for (const input of [
      ...page.querySelectorAll<HTMLInputElement>(controlSelector),
      ...page.querySelectorAll<HTMLTextAreaElement>("textarea"),
    ]) {
      const identity = [
        input.id || input.getAttribute("id"),
        input.name || input.getAttribute("name"),
        input.getAttribute("aria-label"),
        input.getAttribute("placeholder"),
        input.labels?.[0]?.textContent,
      ].join(" ").trim();
      const anonymous = !identity && (input.type === "text" || input.type === "textarea") && input.value;
      if (input.type !== "password" && !sensitive.test(identity) && !anonymous) continue;
      protectedInputs.add(input);
      if (input.value) secretValues.push(input.value);
    }
    // OpenPaaS renders appid as “ID (game name)” on a button, without a combobox role.
    for (const button of page.querySelectorAll<HTMLButtonElement>(
      'button.builder-select-trigger[aria-haspopup="listbox"]',
    )) {
      const identity = [button.id || button.getAttribute("id"), button.getAttribute("aria-label")].join(" ");
      if (!sensitive.test(identity) && !/OpenPaaS\s*(?:Game ID|游戏)/i.test(identity)) continue;
      protectedInputs.add(button);
      const value = text(button.querySelector(".builder-select-value")) || text(button);
      if (value) secretValues.push(value, value.split(/\s+\(/, 1)[0]);
    }
  }
  const controls = (row: HTMLElement, key: string): FormControl[] =>
    Array.from(row.querySelectorAll<HTMLElement>(controlSelector))
      .filter(
        (control) =>
          !row.hasAttribute("data-option-key") || control.closest("[data-option-key]") === row,
      )
      .filter((control) => control.getAttribute("type") !== "hidden")
      .map((control) => {
        const input = control as HTMLInputElement;
        const type =
          control.getAttribute("role") ??
          control.tagName.toLowerCase() + (input.type ? `:${input.type}` : "");
        let value: string | boolean | undefined =
          control.getAttribute("role") === "checkbox"
            ? control.getAttribute("aria-checked") === "true"
            : input.type === "checkbox"
              ? input.checked
              : control.getAttribute("role") === "combobox"
                ? (row.querySelector<HTMLInputElement>('input[type="hidden"]')?.value ??
                  text(control))
                : "value" in control
                  ? String(input.value)
                  : text(control);
        const redacted = protectedInputs.has(input) || sensitive.test(key) || input.type === "password";
        if (redacted) {
          if (typeof value === "string" && value) secretValues.push(value);
          value = value ? "[redacted:nonempty]" : "[redacted:empty]";
        }
        return {
          type,
          disabled: input.disabled === true || control.getAttribute("aria-disabled") === "true",
          value,
          ...(redacted ? { redacted: true } : {}),
        };
      });
  const fields = Array.from(modal.querySelectorAll<HTMLElement>("[data-option-key]")).map((row) => {
    const key = row.getAttribute("data-option-key")!;
    return {
      key,
      label: text(row.querySelector('[data-slot="field-label"]')),
      visible: visible(row),
      controls: controls(row, key),
    };
  });
  if (page) {
    // The application form uses native inputs. Keep the path and output name in
    // the same order as the dialog, even when both inputs share one field row.
    for (const key of ["name", "buildPath", "outputName", "debug", "md5Cache"]) {
      const type = key === "debug" || key === "md5Cache" ? "checkbox" : "text";
      const inputs = [
        ...page.querySelectorAll<HTMLInputElement>(
          `.builder-application-form input[id='field-["common","${key}"]']`,
        ),
      ].filter(visible);
      if (inputs.length > 1) throw new Error(`用例字段不唯一：${key}`);
      const input = inputs[0];
      if (!input || input.type !== type || input.indeterminate || protectedInputs.has(input)) continue;
      const control: FormControl = {
        type: type === "checkbox" ? "checkbox" : "input:text",
        disabled: input.disabled || input.getAttribute("aria-disabled") === "true",
        value: type === "checkbox" ? input.checked : input.value,
      };
      if (key === "outputName") {
        fields.find((field) => field.key === "buildPath")?.controls.push(control);
      } else {
        fields.push({
          key,
          label: input.getAttribute("aria-label") ?? "",
          visible: true,
          controls: [control],
        });
      }
    }
  }
  const unkeyedFields = Array.from(modal.querySelectorAll<HTMLElement>('[data-slot="field"]'))
    .filter((row) => !row.closest("[data-option-key]"))
    .map((row) => {
      const label = text(row.querySelector(':scope > [data-slot="field-label"]'));
      return {
        key: "",
        label,
        visible: visible(row),
        controls: controls(row, label === "OpenPaaS 游戏" ? "appkey" : label),
      };
    })
    .filter((field) => field.label && field.controls.length);
  for (const input of protectedInputs)
    unkeyedFields.push({
      key: "",
      label: "",
      visible: visible(input),
      controls: [{ type: input.type, disabled: !!input.disabled, redacted: true }],
    });
  secretValues.sort((a, b) => b.length - a.length);
  const scrub = (value: string) =>
    secretValues.reduce((result, secret) => result.split(secret).join("[redacted]"), value);
  for (const field of [...fields, ...unkeyedFields]) field.label = scrub(field.label);
  const leafText = Array.from(modal.querySelectorAll<HTMLElement>("div"))
    .filter((element) => visible(element) && !element.children.length)
    .map(text);
  const state = leafText.some((value) =>
    ["该平台暂无可配置参数", "No options available for this platform"].includes(value),
  )
    ? "no-options"
    : leafText.some((value) => /^(加载参数中…|正在加载选项…|Loading options\.\.\.)$/.test(value))
      ? "loading-options"
      : (page && (!title || !page.querySelector(".builder-back-button"))) ||
          !fields.some((field) => field.key === "name" && field.controls.length) ||
          !fields.some((field) => field.key === "buildPath" && field.controls.length >= 2)
        ? "awaiting-fields"
        : "form";
  return {
    state,
    title: scrub(title),
    fields,
    unkeyedFields,
    alerts: Array.from(modal.querySelectorAll<HTMLElement>('[role="alert"]')).map((alert) => ({
      key: alert.closest("[data-option-key]")?.getAttribute("data-option-key") ?? "",
      level: alert.getAttribute("data-type") ?? "unknown",
      message: scrub(text(alert)),
    })),
    sections: Array.from(modal.querySelectorAll<HTMLButtonElement>("button[aria-expanded]")).map(
      (button) => ({
        label: protectedInputs.has(button) ? "[redacted]" : scrub(text(button)),
        expanded: button.getAttribute("aria-expanded") === "true",
      }),
    ),
    buttons: Array.from(modal.querySelectorAll<HTMLButtonElement>("button"))
      .filter(visible)
      .map((button) => ({
        label: protectedInputs.has(button)
          ? "[redacted]"
          : scrub(text(button) || button.getAttribute("aria-label") || ""),
        disabled: button.disabled || button.getAttribute("aria-disabled") === "true",
      })),
  };
}
