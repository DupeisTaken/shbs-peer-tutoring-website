import nextCoreWebVitals from "eslint-config-next/core-web-vitals";
import tseslint from "typescript-eslint";

// Next 16 removed `next lint`; eslint-config-next now ships a native flat config we spread directly.
export default tseslint.config(
  {
    // Local evidence and runtime fixtures must not enter the application's checks.
    ignores: [
      ".next/**",
      "generated/**",
      "outputs/**",
      ".validation/**",
      "coverage/**",
      "backups/**",
      "local-operations/**",
    ],
  },
  ...nextCoreWebVitals,
  {
    files: ["**/*.ts", "**/*.tsx"],
    extends: [
      ...tseslint.configs.recommended,
      ...tseslint.configs.recommendedTypeChecked,
      ...tseslint.configs.stylisticTypeChecked,
    ],
    languageOptions: {
      parserOptions: {
        projectService: true,
      },
    },
    rules: {
      "@typescript-eslint/array-type": "off",
      "@typescript-eslint/consistent-type-definitions": "off",
      "@typescript-eslint/consistent-type-imports": [
        "warn",
        { prefer: "type-imports", fixStyle: "inline-type-imports" },
      ],
      "@typescript-eslint/no-unused-vars": [
        "warn",
        { argsIgnorePattern: "^_" },
      ],
      "@typescript-eslint/require-await": "off",
      "@typescript-eslint/no-misused-promises": [
        "error",
        { checksVoidReturn: { attributes: false } },
      ],
      // Next 16's config enables the new React-Compiler hook rules as errors. They flag standard,
      // working patterns (syncing local state from props in an effect, writing document.cookie),
      // so keep them advisory rather than rewrite working components.
      "react-hooks/set-state-in-effect": "warn",
      "react-hooks/immutability": "warn",
      // Obsolete under `jsx: "react-jsx"` + `tsc --noEmit`; disabling avoids scanning
      // all 2,300+ files for legacy React-in-scope heuristics.
      "react/jsx-uses-react": "off",
      "react/jsx-uses-vars": "off",
      "react/jsx-no-undef": "off",

      // High-signal JSX accessibility guardrails layered atop eslint-config-next's baseline.
      "jsx-a11y/label-has-associated-control": [
        "error",
        { assert: "either", depth: 3 },
      ],
      "jsx-a11y/click-events-have-key-events": "error",
      "jsx-a11y/no-static-element-interactions": "error",
      "jsx-a11y/interactive-supports-focus": "error",
      "jsx-a11y/heading-has-content": "error",
      "jsx-a11y/anchor-is-valid": "error",
      "jsx-a11y/no-autofocus": ["error", { ignoreNonDOM: true }],
      "jsx-a11y/tabindex-no-positive": "error",
      "jsx-a11y/scope": "error",
      "jsx-a11y/no-redundant-roles": "error",
      "jsx-a11y/anchor-has-content": "error",
      "jsx-a11y/aria-role": ["error", { ignoreNonDOM: true }],
      "jsx-a11y/no-aria-hidden-on-focusable": "error",
      "jsx-a11y/no-noninteractive-element-interactions": [
        "error",
        {
          handlers: ["onClick", "onMouseDown", "onMouseUp"],
          dialog: ["onClick"],
        },
      ],
      "jsx-a11y/no-interactive-element-to-noninteractive-role": "error",
      "jsx-a11y/no-noninteractive-element-to-interactive-role": "error",
      "jsx-a11y/iframe-has-title": "error",
      "jsx-a11y/html-has-lang": "error",
      "jsx-a11y/img-redundant-alt": "error",
      "jsx-a11y/no-access-key": "error",
      "jsx-a11y/no-distracting-elements": "error",
      "jsx-a11y/aria-activedescendant-has-tabindex": "error",
    },
  },
  {
    linterOptions: {
      reportUnusedDisableDirectives: true,
    },
  },
);
