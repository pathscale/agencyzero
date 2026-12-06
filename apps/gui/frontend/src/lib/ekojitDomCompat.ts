// WeakMap-backed DOM metadata and element event delegation for ekojit.
//
// In ps-blitz-script-ekojit, per-element addEventListener retains a permanent
// callback root in NativeRealm's 4,096-slot lease table without releasing it
// when the element is detached, and DOM expando/symbol properties allocate
// retained leases without triggering collection first. Storing per-node
// metadata and element listeners in WeakMaps keeps retained root usage bounded
// by the small fixed set of document-level event types regardless of list
// sorting, item deletion, or popover churn.

interface ListenerEntry {
  listener: EventListenerOrEventListenerObject;
  capture: boolean;
  once: boolean;
  signal: AbortSignal | undefined;
}

declare global {
  var __azDomCompat: boolean | undefined;
  var __azFlushScroll: (() => void) | undefined;
  var __azScrollIntoView: ((selector: string) => void) | undefined;
  var __azSetScrollTop: ((selector: string, top: number) => void) | undefined;
  var __azGetScrollHeight: ((selector: string) => number) | undefined;
  var __azSetScrollTopProp: (el: unknown, value: unknown) => number;
  var __azScrollIntoViewEl: (el: unknown) => void;
  var __azGetSlot: (node: unknown) => unknown;
  var __azSetSlot: <T>(node: unknown, value: T) => T;
  var __azGetHostFn: (node: unknown) => (() => unknown) | undefined;
  var __azSetHostFn: (node: unknown, fn: () => unknown) => void;
  var __azGetHost: (node: unknown) => unknown;
  var __azGetStyles: (node: unknown) => Record<string, unknown> | undefined;
  var __azSetStyles: <T extends Record<string, unknown> | undefined>(node: unknown, value: T) => T;
  var __azGetEvOwner: (event: unknown) => unknown;
  var __azSetEvOwner: <T>(event: unknown, value: T) => T;
  var __azGetEv: (node: unknown, key: string) => unknown;
  var __azSetEv: <T>(node: unknown, key: string, value: T) => T;
  var __azStopProp: (event: Event) => void;
  var __azStopImm: (event: Event) => void;
  var __azIsStopped: (event: Event) => boolean;
  var __azScrollHeight: (el: Element | null | undefined) => number;
  var __azScrollLeft: (el: Element | null | undefined) => number;
  var __azGetChecked: (el: unknown) => boolean;
  var __azSetChecked: (el: unknown, value: unknown) => boolean;
  var __azAddEL: (
    target: EventTarget,
    type: string,
    listener: EventListenerOrEventListenerObject | null | undefined,
    options?: boolean | AddEventListenerOptions,
  ) => void;
  var __azRemEL: (
    target: EventTarget,
    type: string,
    listener: EventListenerOrEventListenerObject | null | undefined,
    options?: boolean | EventListenerOptions,
  ) => void;
}

// Non-bubbling container events whose blitz-dom dispatch chain does not include
// document and which are only attached to long-lived containers rather than rows.
const NATIVE_ELEMENT_EVENTS = new Set([
  "load",
  "error",
  "abort",
  "close",
  "open",
  "message",
  "resize",
  // Scroll listeners live on a handful of long-lived containers, never rows,
  // so they cannot exhaust retained roots. Routing them through the delegated
  // flush starved Settings' deferred sections of scroll events.
  "scroll",
]);

export function installEkojitDomCompat(): void {
  if (globalThis.__azDomCompat) return;
  globalThis.__azDomCompat = true;

  const isObj = (v: unknown): v is object =>
    (typeof v === "object" && v !== null) || typeof v === "function";

  const slotMap = new WeakMap<object, unknown>();
  const hostFnMap = new WeakMap<object, () => unknown>();
  const stylesMap = new WeakMap<object, Record<string, unknown>>();
  const evOwnerMap = new WeakMap<object, unknown>();
  const evBagMap = new WeakMap<object, Record<string, unknown>>();
  const stoppedSet = new WeakSet<object>();
  const immediateStoppedSet = new WeakSet<object>();
  const elListeners = new WeakMap<object, Map<string, ListenerEntry[]>>();
  const docInstalledTypes = new WeakMap<object, Set<string>>();
  const checkedMap = new WeakMap<object, boolean>();
  const scrollTopMap = new WeakMap<object, number>();
  const scrollElements = new Set<Element>();
  (globalThis as Record<string, unknown>).__azCompatStats = () => ({
    scrollElements: scrollElements.size,
  });

  const isCheckableInput = (node: unknown): node is HTMLInputElement => {
    if (!isObj(node)) return false;
    const el = node as { nodeType?: number; tagName?: string; type?: string };
    if (el.nodeType !== 1 || el.tagName !== "INPUT") return false;
    const t = el.type;
    return t === "checkbox" || t === "radio";
  };

  const syncCheckedAttr = (input: Element, next: boolean) => {
    input.setAttribute("checked", next ? "true" : "false");
    if (!next) {
      input.removeAttribute("checked");
    }
  };

  globalThis.__azGetChecked = (el) => {
    if (!isObj(el)) return false;
    if (isCheckableInput(el)) {
      if (checkedMap.has(el)) return Boolean(checkedMap.get(el));
      const attr = el.getAttribute("checked");
      return attr !== null && attr !== "false";
    }
    return Boolean((el as Record<string, unknown>)["checked"]);
  };

  globalThis.__azSetChecked = (el, value) => {
    const next = Boolean(value);
    if (!isObj(el)) return next;
    if (isCheckableInput(el)) {
      if (el.type === "radio" && next && el.name && el.ownerDocument) {
        const radios = el.ownerDocument.getElementsByTagName("input");
        for (let i = 0; i < radios.length; i++) {
          const peer = radios[i] as HTMLInputElement;
          if (peer !== el && peer.type === "radio" && peer.name === el.name) {
            checkedMap.set(peer, false);
            syncCheckedAttr(peer, false);
          }
        }
      }
      checkedMap.set(el, next);
      syncCheckedAttr(el, next);
      return next;
    }
    (el as Record<string, unknown>)["checked"] = next;
    return next;
  };

  globalThis.__azGetSlot = (node) => (isObj(node) ? slotMap.get(node) : undefined);
  globalThis.__azSetSlot = (node, value) => {
    if (isObj(node)) {
      if (value === undefined) slotMap.delete(node);
      else slotMap.set(node, value);
    }
    return value;
  };

  globalThis.__azGetHostFn = (node) => (isObj(node) ? hostFnMap.get(node) : undefined);
  globalThis.__azSetHostFn = (node, fn) => {
    if (isObj(node)) hostFnMap.set(node, fn);
  };
  globalThis.__azGetHost = (node) => {
    if (!isObj(node)) return undefined;
    const fn = hostFnMap.get(node);
    if (fn) return fn();
    return (node as Record<string, unknown>)["_$host"];
  };

  globalThis.__azGetStyles = (node) => (isObj(node) ? stylesMap.get(node) : undefined);
  globalThis.__azSetStyles = (node, value) => {
    if (isObj(node)) {
      if (value === undefined) stylesMap.delete(node);
      else stylesMap.set(node, value);
    }
    return value;
  };

  globalThis.__azGetEvOwner = (event) => (isObj(event) ? evOwnerMap.get(event) : undefined);
  globalThis.__azSetEvOwner = (event, value) => {
    if (isObj(event)) evOwnerMap.set(event, value);
    return value;
  };

  globalThis.__azGetEv = (node, key) => {
    if (!isObj(node)) return undefined;
    const bag = evBagMap.get(node);
    if (bag && key in bag) return bag[key];
    return (node as Record<string, unknown>)[key];
  };
  globalThis.__azSetEv = (node, key, value) => {
    if (isObj(node)) {
      let bag = evBagMap.get(node);
      if (!bag) {
        bag = Object.create(null) as Record<string, unknown>;
        evBagMap.set(node, bag);
      }
      bag[key] = value;
    }
    return value;
  };

  globalThis.__azStopProp = (event) => {
    if (isObj(event)) stoppedSet.add(event);
    event["stopPropagation"]();
  };
  globalThis.__azStopImm = (event) => {
    if (isObj(event)) {
      stoppedSet.add(event);
      immediateStoppedSet.add(event);
    }
    event["stopImmediatePropagation"]();
  };
  globalThis.__azIsStopped = (event) =>
    (isObj(event) && stoppedSet.has(event)) || Boolean(event["cancelBubble"]);

  globalThis.__azScrollLeft = (el) => {
    if (!el) return 0;
    const raw = (el as unknown as Record<string, unknown>)["scrollLeft"];
    return typeof raw === "number" && Number.isFinite(raw) ? raw : 0;
  };

  let nextScrollId = 0;
  const ensureScrollSelector = (el: unknown): string | null => {
    if (!el || typeof el !== "object") return null;
    const node = el as {
      nodeType?: number;
      getAttribute?: (name: string) => string | null;
      setAttribute?: (name: string, value: string) => void;
    };
    if (node.nodeType !== 1 || !node.getAttribute || !node.setAttribute) {
      return null;
    }
    let sid = node.getAttribute("data-az-scroll-id");
    if (!sid) {
      sid = String(++nextScrollId);
      node.setAttribute("data-az-scroll-id", sid);
    }
    return `[data-az-scroll-id="${sid}"]`;
  };

  globalThis.__azScrollHeight = (el) => {
    if (!el) return 0;
    const raw = (el as unknown as Record<string, unknown>)["scrollHeight"];
    if (typeof raw === "number" && Number.isFinite(raw)) return raw;
    const selector = ensureScrollSelector(el);
    const nativeH = selector ? globalThis.__azGetScrollHeight?.(selector) ?? 0 : 0;
    if (nativeH > 0) return nativeH;
    const clientH = el.clientHeight || 0;
    let scrollT = 0;
    try {
      scrollT = el.scrollTop || 0;
    } catch {
      scrollT = 0;
    }
    if (typeof el.getBoundingClientRect !== "function") return clientH;
    const hostRect = el.getBoundingClientRect();
    let maxBottom = clientH + scrollT;
    const measureTail = (container: Element) => {
      const kids = container.children;
      if (!kids || kids.length === 0) return;
      for (let i = Math.max(0, kids.length - 3); i < kids.length; i++) {
        const child = kids[i] as Element;
        if (!child || typeof child.getBoundingClientRect !== "function") continue;
        // Skip out-of-flow elements (such as Tailwind `fixed` / `absolute` overlays).
        const cls = typeof child.className === "string" ? ` ${child.className} ` : "";
        if (cls.includes(" fixed ") || cls.includes(" absolute ")) continue;
        const pos = (child as HTMLElement).style?.position;
        if (pos === "fixed" || pos === "absolute") continue;
        const rect = child.getBoundingClientRect();
        if (rect.height === 0 && child.children && child.children.length > 0) {
          measureTail(child);
        } else {
          // Blitz get_client_bounding_rect derives child.top from parent.absolute_position
          // minus parent.scroll_offset.y, so (rect.bottom - hostRect.top) + scrollT is the
          // exact unshifted content bottom inside el.
          const bottom = rect.bottom - hostRect.top + scrollT;
          if (bottom > maxBottom) maxBottom = bottom;
        }
      }
    };
    measureTail(el);
    return Math.ceil(maxBottom);
  };

  const invokeOnElement = (el: EventTarget, event: Event, type: string, wantCapture: boolean) => {
    if (!isObj(el)) return;
    const byType = elListeners.get(el);
    if (!byType) return;
    const list = byType.get(type);
    if (!list || list.length === 0) return;
    const snapshot = list.slice();
    for (let i = 0; i < snapshot.length; i++) {
      if (immediateStoppedSet.has(event)) break;
      const entry = snapshot[i];
      if (entry.capture !== wantCapture) continue;
      if (entry.signal?.aborted) {
        const idx = list.indexOf(entry);
        if (idx !== -1) list.splice(idx, 1);
        continue;
      }
      if (entry.once) {
        const idx = list.indexOf(entry);
        if (idx !== -1) list.splice(idx, 1);
      }
      Object.defineProperty(event, "currentTarget", {
        configurable: true,
        value: el,
      });
      try {
        const fn = entry.listener;
        if (typeof fn === "function") {
          fn.call(el, event);
        } else if (fn && typeof fn.handleEvent === "function") {
          fn.handleEvent(event);
        }
      } finally {
        delete (event as unknown as { currentTarget?: EventTarget }).currentTarget;
      }
    }
  };

  const buildElementPath = (target: EventTarget | null, rootDoc: Document): EventTarget[] => {
    const path: EventTarget[] = [];
    let cur = target as Node | null;
    while (cur && cur !== rootDoc) {
      if (cur.nodeType === 1) path.push(cur);
      cur = cur.parentNode;
    }
    return path;
  };

  const getDocTypeSet = (doc: Document): Set<string> => {
    let types = docInstalledTypes.get(doc);
    if (!types) {
      types = new Set<string>();
      docInstalledTypes.set(doc, types);
    }
    return types;
  };

  // In ps-blitz-dom, non-bubbling events (pointerenter/pointerleave, focus/blur)
  // only walk vec![target] and never reach document. Synthesize them from their
  // bubbling counterparts (pointerover/pointerout, mouseover/mouseout,
  // focusin/focusout), which always walk the full ancestor chain to document.
  const ensureHoverTracker = (
    doc: Document,
    key: string,
    overType: string,
    outType: string,
    enterType: string,
    leaveType: string,
  ) => {
    const types = getDocTypeSet(doc);
    if (types.has(key)) return;
    types.add(key);

    let prevPath: EventTarget[] = [];

    doc["addEventListener"](
      overType,
      (event: Event) => {
        const nextPath = buildElementPath(event.target, doc);
        const prev = prevPath;
        prevPath = nextPath;
        for (let i = 0; i < prev.length; i++) {
          if (!nextPath.includes(prev[i])) {
            invokeOnElement(prev[i], event, leaveType, true);
            invokeOnElement(prev[i], event, leaveType, false);
          }
        }
        for (let i = nextPath.length - 1; i >= 0; i--) {
          if (!prev.includes(nextPath[i])) {
            invokeOnElement(nextPath[i], event, enterType, true);
            invokeOnElement(nextPath[i], event, enterType, false);
          }
        }
      },
      true,
    );

    doc["addEventListener"](
      outType,
      (event: Event) => {
        const related = (event as MouseEvent).relatedTarget as EventTarget | null;
        if (related) return;
        const leaving = prevPath;
        prevPath = [];
        for (let i = 0; i < leaving.length; i++) {
          invokeOnElement(leaving[i], event, leaveType, true);
          invokeOnElement(leaving[i], event, leaveType, false);
        }
      },
      true,
    );
  };

  const ensureFocusTracker = (doc: Document, key: string, bubblingType: string, targetType: string) => {
    const types = getDocTypeSet(doc);
    if (types.has(key)) return;
    types.add(key);

    doc["addEventListener"](
      bubblingType,
      (event: Event) => {
        const path = buildElementPath(event.target, doc);
        for (let i = path.length - 1; i >= 0; i--) {
          invokeOnElement(path[i], event, targetType, true);
          if (globalThis.__azIsStopped(event)) return;
        }
        if (path.length > 0 && path[0] === event.target) {
          invokeOnElement(path[0], event, targetType, false);
        }
      },
      true,
    );
  };

  const ensureDocType = (doc: Document, type: string) => {
    if (type === "pointerenter" || type === "pointerleave") {
      ensureHoverTracker(
        doc,
        "__hover:pointer",
        "pointerover",
        "pointerout",
        "pointerenter",
        "pointerleave",
      );
      return;
    }
    if (type === "mouseenter" || type === "mouseleave") {
      ensureHoverTracker(doc, "__hover:mouse", "mouseover", "mouseout", "mouseenter", "mouseleave");
      return;
    }
    if (type === "focus") {
      ensureFocusTracker(doc, "__focus:in", "focusin", "focus");
      return;
    }
    if (type === "blur") {
      ensureFocusTracker(doc, "__focus:out", "focusout", "blur");
      return;
    }
    if (type === "scroll") {
      const types = getDocTypeSet(doc);
      if (!types.has("__scroll:wheel")) {
        types.add("__scroll:wheel");
        const flushChangedScrollers = () => {
          for (const scroller of Array.from(scrollElements)) {
            if (!(scroller as unknown as { isConnected?: boolean }).isConnected) continue;
            let curTop = 0;
            try {
              curTop = scroller.scrollTop || 0;
            } catch {
              scrollElements.delete(scroller);
              continue;
            }
            const prevTop = scrollTopMap.get(scroller) ?? 0;
            if (curTop !== prevTop) {
              scrollTopMap.set(scroller, curTop);
              const ev = new Event("scroll");
              invokeOnElement(scroller, ev, "scroll", true);
              invokeOnElement(scroller, ev, "scroll", false);
            }
          }
        };
        globalThis.__azFlushScroll = flushChangedScrollers;
        doc["addEventListener"](
          "wheel",
          () => {
            // EkojitDocument::handle_ui_event drains immediate microtasks before poll(),
            // so a second-hop microtask + 0ms timer runs after Blitz's default handle_wheel
            // updates node.scroll_offset.y.
            queueMicrotask(() => queueMicrotask(flushChangedScrollers));
            setTimeout(flushChangedScrollers, 0);
          },
          true,
        );
      }
      return;
    }

    const types = getDocTypeSet(doc);
    if (types.has(type)) return;
    types.add(type);

    if (type === "change" && !types.has("__checkable:click")) {
      types.add("__checkable:click");
      doc["addEventListener"](
        "click",
        (event: Event) => {
          let cur = event.target as Node | null;
          while (cur && cur !== doc) {
            if (isCheckableInput(cur) && !cur.disabled) {
              const prev = globalThis.__azGetChecked(cur);
              const next = cur.type === "radio" ? true : !prev;
              globalThis.__azSetChecked(cur, next);
              break;
            }
            if (cur.nodeType === 1 && (cur as Element).tagName === "LABEL") {
              break;
            }
            cur = cur.parentNode;
          }
        },
        true,
      );
    }

    doc["addEventListener"](
      type,
      (event: Event) => {
        if (globalThis.__azIsStopped(event)) return;
        const path = buildElementPath(event.target, doc);
        for (let i = path.length - 1; i >= 0; i--) {
          invokeOnElement(path[i], event, type, true);
          if (globalThis.__azIsStopped(event)) return;
        }
        if (!event.bubbles && path.length > 0 && path[0] === event.target) {
          invokeOnElement(path[0], event, type, false);
        }
      },
      true,
    );

    doc["addEventListener"](
      type,
      (event: Event) => {
        if (!event.bubbles || globalThis.__azIsStopped(event)) return;
        const path = buildElementPath(event.target, doc);
        for (let i = 0; i < path.length; i++) {
          invokeOnElement(path[i], event, type, false);
          if (globalThis.__azIsStopped(event)) return;
        }
      },
      false,
    );
  };

  globalThis.__azAddEL = (target, type, listener, options) => {
    if (!target || !listener) return;
    const node = target as unknown as { nodeType?: number; ownerDocument?: Document | null };
    if (
      target === globalThis ||
      (typeof document !== "undefined" && target === document) ||
      node.nodeType !== 1 ||
      NATIVE_ELEMENT_EVENTS.has(type)
    ) {
      target["addEventListener"](type, listener, options);
      return;
    }
    const capture =
      typeof options === "boolean" ? options : Boolean(options && options.capture);
    const once = typeof options === "object" && options !== null ? Boolean(options.once) : false;
    const signal = typeof options === "object" && options !== null ? options.signal : undefined;
    if (signal?.aborted) return;

    const doc = node.ownerDocument || (typeof document !== "undefined" ? document : null);
    if (!doc) {
      target["addEventListener"](type, listener, options);
      return;
    }
    ensureDocType(doc, type);
    if (type === "scroll") {
      const el = target as Element;
      ensureScrollSelector(el);
      scrollElements.add(el);
      if (!scrollTopMap.has(el)) {
        scrollTopMap.set(el, 0);
      }
    }

    let byType = elListeners.get(target);
    if (!byType) {
      byType = new Map<string, ListenerEntry[]>();
      elListeners.set(target, byType);
    }
    let list = byType.get(type);
    if (!list) {
      list = [];
      byType.set(type, list);
    }
    for (let i = 0; i < list.length; i++) {
      if (list[i].listener === listener && list[i].capture === capture) return;
    }
    list.push({ listener, capture, once, signal });
  };

  globalThis.__azRemEL = (target, type, listener, options) => {
    if (!target || !listener) return;
    const node = target as unknown as { nodeType?: number };
    if (
      target === globalThis ||
      (typeof document !== "undefined" && target === document) ||
      node.nodeType !== 1 ||
      NATIVE_ELEMENT_EVENTS.has(type)
    ) {
      target["removeEventListener"](type, listener, options);
      return;
    }
    const capture =
      typeof options === "boolean" ? options : Boolean(options && options.capture);
    const byType = elListeners.get(target);
    if (!byType) return;
    const list = byType.get(type);
    if (!list) return;
    for (let i = 0; i < list.length; i++) {
      if (list[i].listener === listener && list[i].capture === capture) {
        list.splice(i, 1);
        return;
      }
    }
  };
  globalThis.__azSetScrollTopProp = (el, value) => {
    const top = Number(value) || 0;
    const selector = ensureScrollSelector(el);
    if (selector) {
      globalThis.__azSetScrollTop?.(selector, top);
    } else if (el && typeof el === "object") {
      (el as { scrollTop?: number }).scrollTop = top;
    }
    return top;
  };

  globalThis.__azScrollIntoViewEl = (el) => {
    const selector = ensureScrollSelector(el);
    if (selector) {
      globalThis.__azScrollIntoView?.(selector);
    }
  };
}

installEkojitDomCompat();
