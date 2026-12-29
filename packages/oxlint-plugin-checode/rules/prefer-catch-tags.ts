import { defineRule, type ESTree } from "@oxlint/plugins";

const MESSAGE = "Catch known tags with `Effect.catchTags({ Tag: handler })`, even for one tag.";

export default defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description: "Require `Effect.catchTags` over `Effect.catchTag`.",
    },
  },
  createOnce(context) {
    const effectNamespaces = new Set<string>();

    const resetFileState = () => {
      effectNamespaces.clear();
    };

    const isEffectNamespace = (identifier: ESTree.IdentifierReference) => {
      let scope = context.sourceCode.getScope(identifier);
      while (true) {
        const variable = scope.set.get(identifier.name);
        if (variable !== undefined) {
          return variable.defs.some(
            (def) =>
              def.type === "ImportBinding" &&
              def.node.type === "ImportNamespaceSpecifier" &&
              def.parent?.type === "ImportDeclaration" &&
              def.parent.source.value === "effect/Effect",
          );
        }
        if (scope.upper === null) return false;
        scope = scope.upper;
      }
    };

    return {
      before: resetFileState,
      Program(node) {
        for (const statement of node.body) {
          if (statement.type !== "ImportDeclaration") continue;
          if (statement.source.value !== "effect/Effect") continue;
          for (const specifier of statement.specifiers) {
            if (specifier.type === "ImportNamespaceSpecifier") {
              effectNamespaces.add(specifier.local.name);
            } else if (
              specifier.type === "ImportSpecifier" &&
              (specifier.imported.type === "Identifier"
                ? specifier.imported.name
                : specifier.imported.value) === "catchTag"
            ) {
              context.report({ node: specifier, message: MESSAGE });
            }
          }
        }
      },
      MemberExpression(node) {
        if (
          effectNamespaces.size > 0 &&
          !node.computed &&
          node.object.type === "Identifier" &&
          node.property.type === "Identifier" &&
          node.property.name === "catchTag" &&
          effectNamespaces.has(node.object.name) &&
          isEffectNamespace(node.object)
        ) {
          context.report({ node, message: MESSAGE });
        }
      },
    };
  },
});
