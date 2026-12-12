import { defineConfig } from 'tsdown';

// 发布产物：输出 ESM 与类型声明；仓库内开发仍直连 src (发布时由 publishConfig 换成 dist)
export const config = defineConfig({
  entry: {
    index: 'src/index.ts'
  },
  format: 'esm',
  platform: 'neutral',
  sourcemap: false,
  dts: { sourcemap: false },
  clean: true
});

export default config;
