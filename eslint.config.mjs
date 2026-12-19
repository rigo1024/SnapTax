import firebaseSecurityRules from "@firebase/eslint-plugin-security-rules";

export default [
  {
    ignores: ["dist/**/*", "node_modules/**/*", "src/**/*", "server.ts"],
  },
  {
    files: ["**/*.rules"],
    ...firebaseSecurityRules.configs["flat/recommended"],
  },
];
