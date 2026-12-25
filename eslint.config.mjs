import firebaseRulesPlugin from '@firebase/eslint-plugin-security-rules';

export default [
  {
    ignores: ['dist/**/*', 'node_modules/**/*', 'lecture-notes/**/*'],
  },
  firebaseRulesPlugin.configs['flat/recommended'],
];
