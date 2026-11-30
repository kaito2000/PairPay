// テスト実行用の読み込みフック: Vite を使わずに、このリポジトリの .ts を Node で読み込む
// (型だけの import を取り除くため、Node の型ストリップではなく TypeScript で変換する)
import { register } from 'node:module';

const typescript = import.meta.resolve('typescript');
const root = new URL('../', import.meta.url).href;

const loader = `
  import ts from ${JSON.stringify(typescript)};
  import { readFileSync } from 'node:fs';
  const root = ${JSON.stringify(root)};
  export async function load(url, context, nextLoad) {
    const path = url.split('?')[0];
    if (!path.startsWith(root) || path.includes('/node_modules/') || !path.endsWith('.ts')) {
      return nextLoad(url, context);
    }
    const out = ts.transpileModule(readFileSync(new URL(path), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    // Vite の import.meta.env の代わり。.env は読まないので、実際の接続先は入らない
    const prefix = path.startsWith(root + 'src/') ? 'import.meta.env = {};' : '';
    return { format: 'module', shortCircuit: true, source: prefix + out };
  }
`;

register(`data:text/javascript,${encodeURIComponent(loader)}`);
