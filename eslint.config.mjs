import tseslint from 'typescript-eslint';
export default [{ignores:['**/node_modules/**','dist/**','**/.next/**','.local/**','**/generated/**','**/migrations/**']},...tseslint.configs.recommended];
