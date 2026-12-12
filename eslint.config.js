import tseslint from "typescript-eslint";
export default [
  {
    ignores: [
      "dist/**",
      "artifacts/**",
      "apps/dashboard/dist/**",
      "data/**",
      "node_modules/**",
    ],
  },
  ...tseslint.configs.recommended,
];
