import { transformSync, type PluginObj } from "@babel/core";
import type { RsbuildPlugin } from "@rsbuild/core";

function patchSolidWebRuntime(code: string): string {
  const checks: Array<[string, string]> = [
    ["[$$SLOT] = ", "slot writes"],
    ["[$$SLOT]", "slot reads"],
    ["node._$styles", "style cache"],
    ["e[$$EVENT_OWNER]", "event owner"],
    ["node[`$$${name}`]", "addEvent handler"],
    ["let handler = node[key];", "eventHandler lookup"],
    ["const data = node[`${key}Data`];", "eventHandler data lookup"],
    ["if (e.cancelBubble) return;", "cancelBubble check"],
    ["value[$$HOST] = host;", "host tag"],
    ["function setProperty(node, name, value) {", "setProperty"],
    ["else node[prop] = value;", "assignProp DOMWithState"],
  ];
  for (const [needle, label] of checks) {
    if (!code.includes(needle)) {
      throw new Error(`@solidjs/web compat transform missed expected ${label} pattern: ${needle}`);
    }
  }

  let out = code;

  // 1. Replace Symbol($$SLOT) reads/writes with WeakMap helpers.
  out = out.replace(
    /\b([A-Za-z_$][\w$]*)\[\$\$SLOT\]\s*=\s*([^;\n]+);/g,
    "globalThis.__azSetSlot($1, $2);",
  );
  out = out.replace(
    /\b([A-Za-z_$][\w$]*(?:\[[^\]]+\])?)\[\$\$SLOT\]/g,
    "globalThis.__azGetSlot($1)",
  );

  // 2. Replace $$HOST / _$host with WeakMap helpers.
  out = out.replace(
    `  } else if (value && value.nodeType && value[$$HOST] !== host) {
    value[$$HOST] = host;
    Object.defineProperty(value, "_$host", {
      get: host,
      configurable: true
    });
  }`,
    `  } else if (value && value.nodeType && globalThis.__azGetHostFn(value) !== host) {
    globalThis.__azSetHostFn(value, host);
  }`,
  );
  out = out.replace(/\b([A-Za-z_$][\w$]*(?:\.host)?)\._\$host\b/g, "globalThis.__azGetHost($1)");

  // 3. Replace node._$styles with WeakMap helpers.
  out = out.replace(
    `    applied = node._$styles = prev ? {
      ...prev
    } : {};`,
    `    applied = globalThis.__azSetStyles(node, prev ? {
      ...prev
    } : {});`,
  );
  out = out.replace(/node\._\$styles\s*=\s*undefined;/g, "globalThis.__azSetStyles(node, undefined);");
  out = out.replace(/\bnode\._\$styles\b/g, "globalThis.__azGetStyles(node)");

  // 4. Replace e[$$EVENT_OWNER] with WeakMap helpers.
  out = out.replace(/e\[\$\$EVENT_OWNER\]\s*=\s*owner \|\| true;/g, "globalThis.__azSetEvOwner(e, owner || true);");
  out = out.replace(/\be\[\$\$EVENT_OWNER\]/g, "globalThis.__azGetEvOwner(e)");

  // 5. Replace delegated handler expandos in addEvent + eventHandler and release temporary Event descriptors.
  // Always pass a callback as the replace() replacer so "$$" is never collapsed to "$".
  out = out.replace(
    `  if (delegate) {
    if (Array.isArray(handler)) {
      node[\`$$\${name}\`] = handler[0];
      node[\`$$\${name}Data\`] = handler[1];
    } else node[\`$$\${name}\`] = handler;`,
    () => `  if (delegate) {
    if (Array.isArray(handler)) {
      globalThis.__azSetEv(node, \`$$\${name}\`, handler[0]);
      globalThis.__azSetEv(node, \`$$\${name}Data\`, handler[1]);
    } else globalThis.__azSetEv(node, \`$$\${name}\`, handler);`,
  );
  out = out.replace(
    "let handler = node[key];",
    "let handler = globalThis.__azGetEv(node, key);",
  );
  out = out.replace(
    "const data = node[`${key}Data`];",
    "const data = globalThis.__azGetEv(node, `${key}Data`);",
  );
  out = out.replace(
    "if (e.cancelBubble) return;",
    "if (globalThis.__azIsStopped(e)) return;",
  );
  out = out.replace(
    `  Object.defineProperty(e, "currentTarget", {
    configurable: true,
    get() {
      return node || boundary || document;
    }
  });`,
    `  try {
  Object.defineProperty(e, "currentTarget", {
    configurable: true,
    get() {
      return node || boundary || document;
    }
  });`,
  );
  out = out.replace(
    `  retarget(oriTarget);\n}\nfunction insertExpression`,
    `  retarget(oriTarget);\n  } finally {\n    delete e.currentTarget;\n    delete e.target;\n  }\n}\nfunction insertExpression`,
  );

  // 6. Sync input.checked writes to DOM checked attribute / SpecialElementData::CheckboxInput.
  out = out.replace(
    `function setProperty(node, name, value) {\n  if (isHydrating(node)) return;\n  node[name] = value;\n}`,
    `function setProperty(node, name, value) {\n  if (isHydrating(node)) return;\n  if (name === "checked") { globalThis.__azSetChecked(node, value); return; }\n  node[name] = value;\n}`,
  );
  out = out.replace(
    `else node[prop] = value;`,
    `else if (prop === "checked") globalThis.__azSetChecked(node, value); else node[prop] = value;`,
  );

  if (out.includes("[$$SLOT]") || out.includes("._$styles") || out.includes("[$$EVENT_OWNER]")) {
    throw new Error("@solidjs/web compat transform left residual DOM expando references");
  }
  return out;
}

function ekojitBundleAstPlugin(): PluginObj {
  return {
    name: "az-ekojit-dom-compat",
    visitor: {
      AssignmentExpression(path) {
        const left = path.node.left;
        if (
          path.node.operator === "=" &&
          left.type === "MemberExpression" &&
          !left.computed &&
          left.property.type === "Identifier" &&
          left.object.type !== "Super"
        ) {
          if (left.property.name.startsWith("$$")) {
            path.replaceWith({
              type: "CallExpression",
              callee: {
                type: "MemberExpression",
                object: { type: "Identifier", name: "globalThis" },
                property: { type: "Identifier", name: "__azSetEv" },
                computed: false,
              },
              arguments: [
                left.object,
                { type: "StringLiteral", value: left.property.name },
                path.node.right,
              ],
            });
          } else if (left.property.name === "checked") {
            path.replaceWith({
              type: "CallExpression",
              callee: {
                type: "MemberExpression",
                object: { type: "Identifier", name: "globalThis" },
                property: { type: "Identifier", name: "__azSetChecked" },
                computed: false,
              },
              arguments: [left.object, path.node.right],
            });
          } else if (left.property.name === "scrollTop") {
            path.replaceWith({
              type: "CallExpression",
              callee: {
                type: "MemberExpression",
                object: { type: "Identifier", name: "globalThis" },
                property: { type: "Identifier", name: "__azSetScrollTopProp" },
                computed: false,
              },
              arguments: [left.object, path.node.right],
            });
          }
        }
      },
      CallExpression(path) {
        const callee = path.node.callee;
        if (
          callee.type !== "MemberExpression" ||
          callee.computed ||
          callee.property.type !== "Identifier" ||
          callee.object.type === "Super"
        ) {
          return;
        }
        const prop = callee.property.name;
        let helper: string | null = null;
        if (prop === "addEventListener") {
          helper = "__azAddEL";
        } else if (prop === "removeEventListener") {
          helper = "__azRemEL";
        } else if (prop === "stopPropagation" && path.node.arguments.length === 0) {
          helper = "__azStopProp";
        } else if (prop === "stopImmediatePropagation" && path.node.arguments.length === 0) {
          helper = "__azStopImm";
        } else if (prop === "scrollIntoView") {
          helper = "__azScrollIntoViewEl";
        }
        if (!helper) return;
        path.replaceWith({
          type: "CallExpression",
          callee: {
            type: "MemberExpression",
            object: { type: "Identifier", name: "globalThis" },
            property: { type: "Identifier", name: helper },
            computed: false,
          },
          arguments: [callee.object, ...path.node.arguments],
        });
      },
      MemberExpression(path) {
        if (
          path.node.computed ||
          path.node.property.type !== "Identifier" ||
          path.node.object.type === "Super"
        ) {
          return;
        }
        // Do not rewrite assignment targets or method callees.
        if (
          (path.parentPath.isAssignmentExpression() && path.parentPath.node.left === path.node) ||
          (path.parentPath.isUpdateExpression() && path.parentPath.node.argument === path.node) ||
          (path.parentPath.isCallExpression() && path.parentPath.node.callee === path.node)
        ) {
          return;
        }
        const prop = path.node.property.name;
        const helper =
          prop === "scrollHeight"
            ? "__azScrollHeight"
            : prop === "scrollLeft"
              ? "__azScrollLeft"
              : prop === "checked" &&
                  path.node.object.type === "MemberExpression" &&
                  !path.node.object.computed &&
                  path.node.object.property.type === "Identifier" &&
                  (path.node.object.property.name === "currentTarget" ||
                    path.node.object.property.name === "target")
                ? "__azGetChecked"
                : null;
        if (!helper) return;
        path.replaceWith({
          type: "CallExpression",
          callee: {
            type: "MemberExpression",
            object: { type: "Identifier", name: "globalThis" },
            property: { type: "Identifier", name: helper },
            computed: false,
          },
          arguments: [path.node.object],
        });
      },
    },
  };
}

export function pluginEkojitDomCompat(): RsbuildPlugin {
  return {
    name: "az:ekojit-dom-compat",
    setup(api) {
      api.transform(
        { test: /@solidjs[\\/]web[\\/]dist[\\/]web\.js$/ },
        ({ code }) => patchSolidWebRuntime(code),
      );

      api.processAssets({ stage: "additional" }, async ({ assets, compilation, sources }) => {
        for (const [name, asset] of Object.entries(assets)) {
          if (!name.endsWith(".js")) continue;
          const input = asset.source().toString();
          const result = transformSync(input, {
            filename: name,
            babelrc: false,
            configFile: false,
            compact: false,
            sourceMaps: false,
            plugins: [ekojitBundleAstPlugin],
          });
          if (result?.code) {
            compilation.updateAsset(name, new sources.RawSource(result.code));
          }
        }
      });
    },
  };
}
