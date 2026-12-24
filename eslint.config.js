import eslint from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  eslint.configs.recommended,
  ...tseslint.configs.strict,
  {
    ignores: ["dist/", "node_modules/", "*.config.*"],
  },
  {
    files: ["tests/e2e/*.mjs"],
    languageOptions: {
      globals: {
        AbortSignal: "readonly",
        PointerEvent: "readonly",
        SVGGraphicsElement: "readonly",
        URL: "readonly",
        WheelEvent: "readonly",
        console: "readonly",
        document: "readonly",
        fetch: "readonly",
        getComputedStyle: "readonly",
        localStorage: "readonly",
        process: "readonly",
        setTimeout: "readonly",
        window: "readonly",
      },
    },
  },
  {
    rules: {
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
      // 200+ existing `x!` sites guard upstream — keep visible, don't block CI.
      "@typescript-eslint/no-non-null-assertion": "warn",
    },
  }
);
