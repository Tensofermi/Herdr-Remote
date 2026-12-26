import parser from '@typescript-eslint/parser';

export default [
  { ignores: ['**/wire.generated.ts'] },
  {
    files: ['{android/src,desktop/src,ui}/**/*.{ts,tsx}', 'ui/tests/*.mjs'],
    languageOptions: { parser },
    rules: {
      'no-async-promise-executor': 'error',
      'no-constant-binary-expression': 'error',
      'no-dupe-else-if': 'error',
      'no-duplicate-case': 'error',
      'no-fallthrough': 'error',
      'no-promise-executor-return': 'error',
      'no-self-assign': 'error',
      'no-unreachable': 'error',
      'no-unsafe-finally': 'error',
      'no-unsafe-optional-chaining': 'error',
      'use-isnan': 'error',
    },
  },
];
