# SkyNote AI 画布助手

把自然语言请求转成可编辑的画布节点与连线。宿主提供画布、模型和会话存储，插件负责工具调用、审批、分步写入和会话上下文。可接入已有编辑器，也可在没有界面的环境中运行。

[离线示例源码](./examples/flow.ts) · [浏览器接入示例](./examples/integration.ts) · [演练场](https://playground.skynote.top/?example=ai) · [功能文档](https://docs.skynote.top/plugins/ai)

## 主要能力

- 读取画布和选区，创建、修改、排列或删除已注册的节点与连线。
- 选择逐步写入或整轮提交。逐步写入时，停止生成后保留已完成的步骤。
- 内置 Chat Completions 和 Responses 适配器，也可以实现 `AIProvider`。
- 用 `AICapability` 注册业务工具与提示词，通过 `AISessionStore` 接入持久化存储。

## 安装与接入

本示例适用于 `0.1.0-beta.1`。示例通过基础节点插件注册形状和便签，已有基础节点的编辑器可以直接复用 `editor.engine`。

```sh
pnpm add @skynote/core@beta @skynote/plugins-basic@beta @skynote/plugin-ai@beta
```

将以下代码保存为 `demo.mjs`，运行 `node demo.mjs`。示例使用固定响应，不联网，也不需要密钥。

```js
import { SkyNoteEngine } from '@skynote/core';
import { BasicNodesPlugin } from '@skynote/plugins-basic';
import { AIAgentClient, MemoryAISessionStore, createCoreCanvasPort, createCoreCanvasTools } from '@skynote/plugin-ai';

const engine = new SkyNoteEngine().use(new BasicNodesPlugin());
const client = new AIAgentClient({
  canvas: createCoreCanvasPort(engine, 'demo'),
  tools: createCoreCanvasTools(engine),
  store: new MemoryAISessionStore(),
  provider: {
    id: 'demo',
    async complete({ messages }) {
      if (messages.at(-1)?.role === 'tool') {
        return { text: '完成', finishReason: 'stop', toolCalls: [] };
      }
      return {
        text: '',
        finishReason: 'tool_calls',
        toolCalls: [
          {
            id: 'note-1',
            name: 'create_nodes_and_connectors',
            argumentsJson: JSON.stringify({ nodes: [{ node_type: 'sticky', text: '今天的想法' }] })
          }
        ]
      };
    }
  }
});

try {
  const result = await client.send('添加一张便签');
  if (result.status !== 'completed' || result.appliedNodeIds.length !== 1) {
    throw new Error(result.error?.message ?? '未创建便签');
  }
  console.log(result.appliedNodeIds);
} finally {
  engine.destroy();
}
```

替换为真实模型之前，请接入审批事件。收到 `confirm:required` 时，向用户展示 `event.confirmation.summary`，再调用 `client.respondConfirmation(event.confirmation.confirmationId, approved)`。默认按需审批。可用 `client.stop()` 停止当前轮次。

插件不附带对话 UI、截图渲染器、模型服务或永久存储。截图、附件和会话的保存与发送范围由宿主控制。请勿把长期服务密钥打包进网页。

## 源码开发

按[公共工作区](https://github.com/skynote-universe/skynote)的说明装配基础 SDK，再检出本仓到 `pro/plugin-ai`。使用 Node.js 22.12 或更高版本和 pnpm 10.12.4。

```sh
pnpm install --no-frozen-lockfile
pnpm --filter @skynote/plugin-ai typecheck
pnpm --filter @skynote/plugin-ai test
pnpm --filter @skynote/plugin-ai build
```

## 参与贡献

请阅读[许可证第 7 条](./LICENSE)，并在 PR 模板中勾选贡献授权。直接提交者在取得写权限前书面确认。

## 许可证

[SkyNote 高级插件源码可见许可证 1.0 及 AI 插件附加授权](./LICENSE)。保留许可声明、在产品中清晰展示 [Powered by SkyNote](https://github.com/skynote-universe/skynote) 并遵守独立再分发限制后可免费商用。去署名白标请联系 skyfish4096@gmail.com。第三方模型费用另计。
