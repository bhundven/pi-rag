import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "dist/",
      "node_modules/",
      "coverage/",
      // e2e fixtures are deliberately untyped sample code, not project source.
      "test/e2e/test-fixtures/",
    ],
  },
  ...tseslint.configs.strictTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      // A dependency-free tool should not reach for `any` to silence a type.
      "@typescript-eslint/no-explicit-any": "error",
    },
  },
  {
    // This config file is not part of the TypeScript project, so lint it without
    // type information rather than excluding it.
    files: ["**/*.mjs"],
    extends: [tseslint.configs.disableTypeChecked],
  },
);
