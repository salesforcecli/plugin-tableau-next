import tsconfigs from 'eslint-config-salesforce-typescript';
import plugin from 'eslint-plugin-sf-plugin';

export default [
  ...tsconfigs,
  ...plugin.configs.recommended,
  {
    // Tests read raw API payloads (fixtures and stubbed responses) whose keys are the server's
    // (chart_1, visualization_1), and poke into them without typing every shape.
    files: ['test/**/*.ts'],
    rules: {
      camelcase: 'off',
      '@typescript-eslint/no-unsafe-argument': 'off',
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-call': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-return': 'off',
    },
  },
];
