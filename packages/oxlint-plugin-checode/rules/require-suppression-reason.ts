import { defineRule, type ESTree } from "@oxlint/plugins";

const DIRECTIVE_PATTERN =
  /^\s*\*?\s*(?:(?:oxlint|eslint)-(?:disable|enable)|@ts-(?:expect-error|ignore|nocheck)|@effect-diagnostics)/u;
const TS_DIRECTIVE_PATTERN = /^\s*\*?\s*@ts-(?:expect-error|ignore|nocheck)(?![\w-])(.*)$/su;
const EMPTY_COMMENT_PATTERN = /^[\s*]*$/u;

export default defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description: "Require every lint or type-checker suppression to say why.",
    },
  },
  createOnce(context) {
    return {
      Program() {
        const { sourceCode } = context;
        const comments = sourceCode.getAllComments();
        if (comments.length === 0) return;

        let ownLineCommentsByEndLine: Map<number, ESTree.Comment> | undefined;
        const getOwnLineCommentsByEndLine = () => {
          if (ownLineCommentsByEndLine === undefined) {
            ownLineCommentsByEndLine = new Map<number, ESTree.Comment>();
            for (const comment of comments) {
              const { line, column } = comment.loc.start;
              if ((sourceCode.lines[line - 1] ?? "").slice(0, column).trim() === "") {
                ownLineCommentsByEndLine.set(comment.loc.end.line, comment);
              }
            }
          }
          return ownLineCommentsByEndLine;
        };

        const explainedAbove = (directive: ESTree.Comment) => {
          const byEndLine = getOwnLineCommentsByEndLine();
          let above = byEndLine.get(directive.loc.start.line - 1);
          while (
            above &&
            (DIRECTIVE_PATTERN.test(above.value) || EMPTY_COMMENT_PATTERN.test(above.value))
          ) {
            above = byEndLine.get(above.loc.start.line - 1);
          }
          return above !== undefined;
        };

        let mayHaveDisableDirective = false;
        for (const comment of comments) {
          if (!mayHaveDisableDirective && comment.value.includes("disable")) {
            mayHaveDisableDirective = true;
          }
          const after = TS_DIRECTIVE_PATTERN.exec(comment.value)?.[1];
          if (after === undefined || after.replace(/^[\s:-]+/u, "").trim()) continue;
          if (explainedAbove(comment)) continue;
          context.report({
            loc: comment.loc,
            message:
              "Say why: write the reason after the directive or in a comment on the line above.",
          });
        }

        if (!mayHaveDisableDirective) return;

        for (const directive of sourceCode.getDisableDirectives().directives) {
          if (directive.type === "enable" || directive.justification?.trim()) continue;
          if (explainedAbove(directive.node)) continue;
          context.report({
            loc: directive.node.loc,
            message:
              "Say why: end the directive with `-- reason` or put a comment on the line above.",
          });
        }
      },
    };
  },
});
