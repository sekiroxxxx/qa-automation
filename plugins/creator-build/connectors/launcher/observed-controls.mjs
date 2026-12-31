export const controlOwners = new WeakMap();

export const loginInstructions = '请在 Creator 原窗口完成登录，待工程加载后重新获取用例。';

// Runs in the renderer. Never read form values or send dialog text.
export function visibleLoginPrompt(detail) {
  let expired = false;
  const pending = [...document.querySelectorAll('dialog[open],[aria-modal=true],[role=dialog]')].some(dialog => {
    if (!dialog.getClientRects().length || !dialog.querySelectorAll) return false;
    const labels = [...dialog.querySelectorAll('h1,h2,h3,[role=heading],button,[role=button]')]
      .filter(el => el.getClientRects().length).map(el => el.innerText?.trim());
    expired = labels.some(label =>
      /^(?:您的)?登录(?:状态)?已过期(?:[，,]\s*请重新登录(?:\s*Cocos Creator)?)?\s*[。.]?$/.test(label) ||
      /^Your login credentials have expired, please re-login Cocos Creator\.?$/i.test(label));
    return expired || labels.some(label => /^(?:请先登录|重新登录|登录失效|sign in again|login required)$/i.test(label)) ||
      labels.some(label => /^(?:登\s*录|sign in|log in|login)$/i.test(label)) &&
      [...dialog.querySelectorAll('input[type=password]')].some(el => el.getClientRects().length);
  });
  return expired && detail === 'expiry' ? 'expired' : pending;
}

export function observeDocument({ key, action, entries, childFrames }) {
  const slot = Symbol.for(key);
  if (action === 'init') {
    const win = /win/i.test(navigator.platform || navigator.userAgent || '');
    const normalizeEntry = href => {
      const clean = href.split('#')[0].split('?')[0];
      return win && /^file:/i.test(clean) ? clean.toLowerCase() : clean;
    };
    const normalized = entries.map(normalizeEntry);
    const local = href => normalized.includes(normalizeEntry(href));
    // Creator 3's Builder lives in the editor or sub-window document.
    // Creator 2 can host its web form inside that window in a child frame.
    if (!local(location.href)) {
      if (!childFrames || window.top === window) return;
      let parent;
      try { parent = window.top.location.href; } catch { parent = document.referrer; }
      if (!parent || !local(parent)) return;
    }
  }
  const visible = selector => [...document.querySelectorAll(selector)].some(el => el.getClientRects().length);
  const builderPanel = () => {
    try { return !!globalThis.Editor?.Panel?.find?.('builder'); } catch { return false; }
  };
  const current = () => ({
    ready: document.readyState === 'complete',
    modified: visible('[data-dirty=\"true\"],[data-modified=\"true\"]'),
    modalVisible: visible('input[type=password],dialog[open],[aria-modal=true],[role=dialog]'),
    builder: visible('.builder-application-back,.platform-card,.home-scroll,.home-scenario-coming-soon,.home-empty-platforms,.history-list-scroll,.builder-form-page,.configuration-build-buttons') ||
      builderPanel(),
  });
  if ((action === 'install' || action === 'init') && !window[slot]) {
    let used = false, click, edit, builderEdits = 0, checkedEdits = 0, buildActions = 0, documentId;
    const builderFields = '.builder-form-page,.configuration-build-buttons';
    const events = ['beforeinput', 'input', 'change', 'drop', 'paste', 'cut', 'keydown', 'click'];
    const pointerEvents = ['pointerdown', 'mousedown', 'pointermove'];
    const protect = (conflict = false, invalidateClick = false) => {
      if (conflict || invalidateClick) {
        documentId ??= crypto.getRandomValues(new Uint32Array(4)).join('-');
        if (invalidateClick) buildActions++;
        else builderEdits++;
      } else if (used) return;
      used = true;
      // The renderer marker works even while disconnected. This callback only
      // retains observed human input when the local document later disappears.
      try { Promise.resolve(window[key]?.(documentId, builderEdits, buildActions)).catch(() => {}); } catch {}
    };
    const read = () => ({ ...current(), inputObserved: used, documentId, builderEdits, buildActions, tracked: true });
    // A popup can be outside the trigger's shadow root. Keep the Builder
    // trigger to resolve its aria-controls link when the option is selected.
    let opener, checkBinding;
    const automatedChoices = new WeakSet();
    const inForm = node => {
      for (let current = node; current; current = current.getRootNode?.()?.host)
        if (current.closest?.(builderFields)) return true;
      return false;
    };
    // Track just the activated binding across React's delayed render.
    const watchBinding = (root, changed) => {
      checkBinding?.(true);
      const watcher = new MutationObserver(() => finish());
      const finish = end => {
        if (checkBinding !== finish) return;
        const edited = root.isConnected && changed();
        if (!end && !edited && root.isConnected) return;
        watcher.disconnect();
        checkBinding = undefined;
        if (edited) protect(true);
      };
      checkBinding = finish;
      watcher.observe(root, { childList: true, characterData: true, subtree: true, attributeFilter: ['class', 'value'] });
    };
    const queryField = (field, path) => field?.matches?.('input[type=search],[role=searchbox]') &&
      (path.some(node => node.getAttribute?.('role') === 'listbox' || node.matches?.('.builder-select-filter,.history-search')) ||
       (path.some(node => node.matches?.('.builder-scene-box')) && path.some(node => node.matches?.('.builder-search'))));
    const observeCommand = path => {
      const button = path.find(node => node.matches?.('button.builder-input-clear,button.build-button-link'));
      if (!button || button.matches(':disabled,[aria-disabled=true]')) return;
      if (button.matches('.builder-input-clear')) {
        const box = button.closest('.builder-input');
        const field = box?.querySelector('input');
        if (!field || !inForm(field) || field.disabled || field.readOnly || !field.value || queryField(field, path)) return;
        watchBinding(box, () => box.querySelector('input')?.value === '');
      } else {
        const bar = button.closest('.builder-build-buttons');
        const action = button.closest('.build-button-action')?.querySelector('button[data-build-action]')?.dataset.buildAction;
        if (!bar || !action) return;
        // A history record's connector does not describe the active form.
        if (inForm(button)) {
          const linked = button.classList.contains('is-linked');
          watchBinding(bar, () => {
            const target = [...bar.querySelectorAll('button[data-build-action]')].find(node => node.dataset.buildAction === action);
            const link = target?.closest('.build-button-action')?.querySelector('.build-button-link');
            return link && link.classList.contains('is-linked') !== linked;
          });
        }
      }
      // The command invalidates an in-flight click. Subsequent operations
      // see an edit only if the bound value actually changes.
      protect(false, true);
    };
    const observeChoice = event => {
      const path = event.composedPath?.() || [];
      const option = path.find(node => node.getAttribute?.('role') === 'option');
      const direct = !option && path.find(node => node.matches?.('button,[role=combobox]') ||
        (node.getAttribute?.('aria-controls') && !node.matches?.('input[type=search],[role=searchbox]')));
      if (direct && inForm(direct)) opener = direct;
      if (event.type === 'click' && (!option || automatedChoices.delete(option))) return;
      if (event.type === 'keydown') {
        const space = event.key === ' ' && !path[0]?.matches?.('input,textarea,[contenteditable=true]');
        if (event.isComposing || (event.key !== 'Enter' && !space)) return;
      }
      const list = path.find(node => node.getAttribute?.('role') === 'listbox');
      let trigger = direct;
      if (list?.id) {
        const bound = node => node?.isConnected && node.getAttribute('aria-controls') === list.id && inForm(node);
        const find = root => [...root.querySelectorAll('[aria-controls]')].find(bound);
        const root = list.getRootNode?.() ?? document;
        trigger = bound(opener) ? opener : find(root) ?? (root !== document && find(document));
      }
      if (!trigger || !inForm(trigger)) return;
      const id = trigger.getAttribute('aria-controls');
      if (!id) return;
      const root = trigger.getRootNode?.() ?? document;
      const menu = list ?? root.getElementById?.(id) ?? document.getElementById?.(id);
      if (menu && menu.getAttribute('role') !== 'listbox') return;
      if (!list && trigger.getAttribute('aria-expanded') !== 'true' && !menu?.getClientRects().length) return;
      const active = trigger.getAttribute('aria-activedescendant') || menu?.getAttribute('aria-activedescendant');
      const item = option ?? (active && menu?.querySelectorAll
        ? [...menu.querySelectorAll('[role=option]')].find(node => node.id === active) : undefined);
      if (item?.matches?.(':disabled,[aria-disabled=true],[data-disabled]')) return;
      checkBinding?.(true);
      // An enabled, distinct option is already targeted even if the caption
      // is rendered later. Moving the active highlight alone never comes here.
      const label = trigger.textContent;
      const selected = item?.getAttribute('aria-selected');
      if (selected === 'false' || (selected !== 'true' && item?.textContent?.trim() &&
          item.textContent.trim() !== label.trim())) return protect(true);
      // Keyboard selection without an active option id: keep only this
      // trigger under observation across delayed renders and passive reads.
      watchBinding(trigger, () => trigger.textContent !== label);
      protect();
    };
    // Builder's number stepper assigns .value directly. Compare on the next
    // event or observation, before a second step can undo the first.
    let checkNumber;
    const numberStep = event => {
      if (!event.isTrusted) return;
      checkNumber?.(true);
      if (event.type === 'mouseup') return;
      const box = event.composedPath?.().find(node => node.matches?.('.builder-input.is-number'));
      const field = box?.querySelector?.('input[type=number]');
      if (!field || field.disabled || field.readOnly || !inForm(box)) return;
      const before = field.value;
      const finish = end => {
        if (checkNumber !== finish) return;
        const changed = field.value !== before;
        if (!end && !changed) return;
        checkNumber = undefined;
        if (changed) protect(true);
      };
      checkNumber = finish;
      if (event.type !== 'mousedown') setTimeout(() => finish(true), 0);
    };
    const buildButton = 'button[data-build-action="build"]';
    const manualBuild = event => {
      const button = event.composedPath?.().find(node => node.matches?.('button[data-build-action],button.builder-preview-retry,button.home-footer-build'));
      if (!button || button.disabled) return;
      if (button.matches('.home-footer-build') || ['build', 'rebuild', 'stage:build'].includes(button.getAttribute('data-build-action')) ||
          (button.matches('.builder-preview-retry') && /^(重新构建|Rebuild)$/i.test(button.innerText.trim())))
        protect(false, true);
    };
    const mark = event => {
      if (!event.isTrusted) return;
      if (event.type === 'keydown' && ['ArrowUp', 'ArrowDown'].includes(event.key)) numberStep(event);
      if (event.type === 'click' || (event.type === 'keydown' && ['Enter', ' '].includes(event.key))) manualBuild(event);
      if (event.type === 'click' || event.type === 'keydown') observeChoice(event);
      if (event.type === 'click') return observeCommand(event.composedPath?.() ?? []);
      if (event.type === 'keydown' && ['Tab', 'Shift', 'Control', 'Meta', 'Alt'].includes(event.key)) return;
      if (edit && event.composedPath()[0] === edit.input) {
        if (event.type === 'beforeinput' && !edit.before && !edit.changed && !edit.blurring &&
            (event.inputType === 'insertText' && event.data === edit.value ||
              !edit.value && ['deleteContentBackward', 'deleteContentForward'].includes(event.inputType))) {
          edit.before = true;
          return;
        }
        if (event.type === 'input' && !edit.changed && !edit.blurring && edit.input.value === edit.value) {
          edit.changed = true;
          return;
        }
        if (event.type === 'change' && edit.blurring && edit.changed && !edit.committed && edit.input.value === edit.value) {
          edit.committed = true;
          return;
        }
      }
      if (click && event.composedPath()[0] === click.input && click.input.checked === click.value &&
          event.type === ['input', 'change'][click.count]) {
        click.count++;
        return;
      }
      // Extra events inside a synchronous attributed input invalidate that
      // operation. Outside it, key presses alone never prove a field changed.
      const path = event.composedPath?.() ?? [];
      protect(!!(edit || click) || (!queryField(path[0], path) && (event.type === 'input' || event.type === 'change') &&
        path.some(node => node.matches?.(builderFields))));
    };
    const pointerInput = event => {
      if (!event.isTrusted) return;
      if (event.type === 'pointerdown' && event.button === 0) manualBuild(event);
      if (event.type === 'mousedown' && event.button === 0) numberStep(event);
      if (event.type === 'pointermove' && event.buttons) checkNumber?.();
      if (used || (event.type === 'pointermove' && !event.buttons)) return;
      if (event.composedPath().some(node => node.localName === 'canvas')) mark(event);
    };
    for (const event of events) window.addEventListener(event, mark, true);
    for (const event of pointerEvents) window.addEventListener(event, pointerInput, true);
    window.addEventListener('wheel', numberStep, true);
    window.addEventListener('mouseup', numberStep, true);
    Object.defineProperty(window, slot, { configurable: true, value: {
      remove() {
        checkNumber?.(true);
        checkBinding?.(true);
        opener = undefined;
        for (const event of events) window.removeEventListener(event, mark, true);
        for (const event of pointerEvents) window.removeEventListener(event, pointerInput, true);
        window.removeEventListener('wheel', numberStep, true);
        window.removeEventListener('mouseup', numberStep, true);
        delete window[slot];
      },
      read() {
        checkNumber?.();
        checkBinding?.();
        checkedEdits = builderEdits;
        return read();
      },
      choice(node, start) {
        if (!start) return automatedChoices.delete(node);
        checkNumber?.(true);
        checkBinding?.(true);
        if (builderEdits !== checkedEdits || read().modalVisible || !node.isConnected ||
            node.getAttribute('role') !== 'option') return false;
        automatedChoices.add(node);
        return true;
      },
      hit(node, x, y) {
        checkNumber?.(true);
        checkBinding?.(true);
        if (builderEdits !== checkedEdits || document.readyState !== 'complete' || read().modalVisible) return false;
        // A hit inside the shadow tree alone cannot rule out an overlay above its host.
        for (;;) {
          const root = node.getRootNode();
          if (node.closest('[inert],[aria-disabled="true"]') || root.elementFromPoint(x, y) !== node) return false;
          if (root === document) return true;
          if (root.mode !== 'open') return false;
          node = root.host;
        }
      },
      // A passive read may update checkedEdits. The submission uses its own
      // fixed revision, captured before the final queue and window checks.
      buildRevision() { return builderEdits + buildActions; },
      submit(button, revision) {
        if (!button.isConnected || button.ownerDocument !== document || !button.matches(buildButton) ||
            button.matches(':active,:disabled,[aria-disabled=true]') || !button.closest('.configuration-build-buttons')) return false;
        const rect = button.getBoundingClientRect();
        if (this.buildRevision() !== revision || !rect.width || !rect.height ||
            !this.hit(button, rect.x + rect.width / 2, rect.y + rect.height / 2) || read().modified) return false;
        HTMLElement.prototype.click.call(button);
        return true;
      },
      // Use Chromium's native editing command in one renderer turn. No
      // keyboard event or asynchronous interval is exempt from observation.
      replace(input, before, value) {
        if (click || edit || !(input instanceof HTMLInputElement) ||
            !['text', 'number', 'url', 'search', 'tel', 'email'].includes(input.type) ||
            !input.isConnected || input.ownerDocument !== document || input.matches(':disabled') ||
            input.readOnly || input.value !== before || before === value) return false;
        const box = input.getBoundingClientRect();
        if (!box.width || !box.height || !this.hit(input, box.x + box.width / 2, box.y + box.height / 2)) return false;
        const root = input.getRootNode();
        // Non-composed changes inside shadow DOM do not reach window.
        const local = event => { if (!event.composed) mark(event); };
        const shadow = root === document ? undefined : root;
        const valid = () => builderEdits === checkedEdits && input.isConnected && !read().modalVisible;
        try {
          for (const type of ['beforeinput', 'input', 'change']) shadow?.addEventListener(type, local, true);
          input.focus({ preventScroll: true });
          input.select();
          if (!valid() || root.activeElement !== input || input.value !== before) throw new Error('CASE_FIELD_CHANGED');
          edit = { input, value };
          if (!document.execCommand(value ? 'insertText' : 'delete', false, value) ||
              !edit.changed || !valid() || input.value !== value || root.activeElement !== input)
            throw new Error('BUILDER_TEXT_UNCONFIRMED');
          edit.blurring = true;
          input.blur();
          if (!valid() || input.value !== value) throw new Error('BUILDER_TEXT_UNCONFIRMED');
          return true;
        } catch (error) {
          protect(true);
          throw error;
        } finally {
          edit = undefined;
          for (const type of ['beforeinput', 'input', 'change']) shadow?.removeEventListener(type, local, true);
        }
      },
      toggle(input, before, value) {
        if (edit || click || !(input instanceof HTMLInputElement) || input.type !== 'checkbox' ||
            !input.isConnected || input.ownerDocument !== document || input.matches(':disabled') ||
            input.readOnly || input.indeterminate || input.checked !== before || value !== !before) return false;
        const box = input.getBoundingClientRect();
        if (!box.width || !box.height || !this.hit(input, box.x + box.width / 2, box.y + box.height / 2)) return false;
        // No asynchronous interval, and no general input exemption. Native
        // activation must synchronously produce this exact pair on this node.
        const root = input.getRootNode();
        const shadow = root === document ? undefined : root;
        // Composed events already reach window. Only supplement local events,
        // passing them through the same trusted target and order checks.
        const local = event => { if (!event.composed) mark(event); };
        click = { input, value, count: 0 };
        try {
          shadow?.addEventListener('input', local, true);
          shadow?.addEventListener('change', local, true);
          HTMLElement.prototype.click.call(input);
          if (click.count !== 2 || builderEdits !== checkedEdits || !input.isConnected || input.checked !== value || input.indeterminate)
            throw new Error('BUILDER_CHECKBOX_UNCONFIRMED');
          return true;
        } catch (error) {
          protect(true);
          throw error;
        } finally {
          click = undefined;
          shadow?.removeEventListener('input', local, true);
          shadow?.removeEventListener('change', local, true);
        }
      },
    } });
  }
  const watch = window[slot];
  if (action === 'remove') return watch?.remove();
  return watch ? watch.read() : { ...current(), tracked: false };
}

// Playwright's trial click also emits pointer events. Check the hit point
// through each embedding document without synthesizing any input.
async function reachable(handle, key) {
  if (!await handle.isVisible() || !await handle.isEnabled()) return false;
  await handle.scrollIntoViewIfNeeded();
  await handle.waitForElementState('stable');
  const box = await handle.boundingBox();
  if (!box) return false;
  let frame = await handle.ownerFrame();
  while (frame?.parentFrame()) {
    const host = await frame.frameElement();
    try {
      const rect = await host.boundingBox();
      if (!rect || !await host.evaluate((node, { key, x, y }) => {
        const local = node.getBoundingClientRect();
        return window[Symbol.for(key)]?.hit(node, local.x + x, local.y + y);
      }, { key, x: box.x + box.width / 2 - rect.x, y: box.y + box.height / 2 - rect.y })) return false;
    } finally { await host.dispose(); }
    frame = frame.parentFrame();
  }
  return !!frame;
}

// Pin the exact node before preparing the submission. A refused click and a
// lost renderer reply have different meanings and neither can be replayed.
export async function clickObservedBuild(button, authorize, signal) {
  // Non-DOM adapters supply just a command. A real locator must have a live
  // owner; failed validation never falls back to a second input path.
  if (!button.page && !button.elementHandle) {
    await authorize();
    if (signal?.aborted) return false;
    await button.click({ noWaitAfter: true });
    return true;
  }
  if (!button.page || !button.elementHandle) return false;
  const page = button.page();
  const owner = controlOwners.get(page.context());
  if (!owner?.isEditorWindow(page.url())) return false;
  const revision = owner.buildRevision();
  const handle = await button.elementHandle();
  if (!handle) return false;
  try {
    if (!await reachable(handle, owner.key)) return false;
    const local = await handle.evaluate((_, key) => window[Symbol.for(key)]?.buildRevision(), owner.key);
    if (!Number.isSafeInteger(local) || owner.buildRevision() !== revision) return false;
    await authorize();
    if (signal?.aborted || owner.buildRevision() !== revision || controlOwners.get(page.context()) !== owner ||
        !owner.isEditorWindow(page.url())) return false;
    const issued = await handle.evaluate((node, { key, local }) => {
      const observer = window[Symbol.for(key)];
      return observer ? observer.submit(node, local) : false;
    }, { key: owner.key, local });
    if (typeof issued !== 'boolean') throw new Error('BUILD_CLICK_UNCONFIRMED');
    return issued;
  } finally { await handle.dispose().catch(() => {}); }
}

// Attribute only the next click on this exact option. Keep Playwright's
// normal actionability and never fall back to a second click after a loss.
export async function clickObservedOption(option, authorize, beforeClick) {
  const page = option.page?.();
  const owner = page && controlOwners.get(page.context?.());
  if (!owner) { await authorize?.(); beforeClick?.(); return option.click(); }
  if (!owner.isEditorWindow(page.url())) throw Object.assign(new Error('BUILDER_WINDOW_CHANGED'), { stopObservation: true });
  const handle = await option.elementHandle();
  if (!handle) throw new Error('BUILDER_OPTION_UNAVAILABLE');
  const mark = start => handle.evaluate((node, { key, start }) =>
    window[Symbol.for(key)]?.choice(node, start), { key: owner.key, start });
  try {
    await authorize?.();
    try {
      if (!await mark(true)) throw new Error('BUILDER_OPTION_UNAVAILABLE');
      beforeClick?.();
      try { await handle.click(); }
      catch (error) {
        owner.protect();
        throw Object.assign(error, { inputPerformed: true, stopObservation: true });
      }
    } finally { await mark(false).catch(() => {}); }
  } finally { await handle.dispose().catch(() => {}); }
}

// false means no click was attempted. A lost evaluation result must never
// cause a fallback click. Keep Playwright actionability checks on the same node.
async function setObservedControl(locator, method, expectedBefore, value, authorize) {
  const page = locator.page?.();
  const owner = page && controlOwners.get(page.context?.());
  if (!owner) return false;
  if (!owner.isEditorWindow(page.url())) throw Object.assign(new Error('BUILDER_WINDOW_CHANGED'), { stopObservation: true });
  const handle = await locator.elementHandle();
  if (!handle) return false;
  try {
    if (!await reachable(handle, owner.key)) return false;
    await authorize?.();
    try {
      const performed = await handle.evaluate((input, args) => {
        const observer = window[Symbol.for(args.key)];
        return observer ? observer[args.method](input, args.expectedBefore, args.value) : false;
      }, { key: owner.key, method, expectedBefore, value });
      if (typeof performed !== 'boolean') throw new Error('BUILDER_INPUT_UNCONFIRMED');
      return performed;
    } catch (error) {
      owner.protect();
      throw Object.assign(error, { inputPerformed: true });
    }
  } finally { await handle.dispose().catch(() => {}); }
}

export async function setObservedCheckbox(locator, expectedBefore, value, authorize) {
  if (typeof expectedBefore !== 'boolean' || value !== !expectedBefore) return false;
  if (!controlOwners.has(locator.page?.()?.context?.())) await authorize?.();
  const handled = await setObservedControl(locator, 'toggle', expectedBefore, value, authorize);
  // The form driver must not fall back to a second, unobserved input if
  // the active observer refused ownership, visibility or an overlay check.
  if (authorize && !handled && controlOwners.has(locator.page?.()?.context?.()))
    throw Object.assign(new Error('BUILDER_CHECKBOX_UNAVAILABLE'), { stopObservation: true, inputRefused: true });
  return handled;
}

export async function fillObservedControl(locator, value, authorize, expectedBefore) {
  if (!controlOwners.has(locator.page?.()?.context?.())) await authorize?.();
  if (!controlOwners.has(locator.page?.()?.context?.())) {
    // Uninstrumented adapters have no observer to attribute the input to.
    await locator.fill(value);
    await authorize?.();
    await locator.press('Tab');
    return;
  }
  const before = await locator.inputValue();
  if (typeof expectedBefore === 'number' ? !before.trim() || Number(before) !== expectedBefore :
      expectedBefore !== undefined && before !== expectedBefore)
    throw Object.assign(new Error('CASE_FIELD_CHANGED'), { stopObservation: true });
  if (!await setObservedControl(locator, 'replace', before, value, authorize))
    throw Object.assign(new Error('BUILDER_TEXT_UNAVAILABLE'), { stopObservation: true, inputRefused: true });
}

