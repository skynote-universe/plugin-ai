/**
 * @file staging.ts
 * @description 写操作暂存计划缓冲区：在循环等待期间暂存计划、管理临时引用与前置条件，提交时通过单次同步 batch 应用
 */

import type {
  AICanvasPort,
  AIPlanPrecondition,
  AIPlanSummaryItem,
  AIStagedOperation,
  AITempRefResolver
} from '../types';

export class AIPlanBuffer {
  private readonly operations: AIStagedOperation[] = [];
  private readonly knownTempRefs = new Set<string>();
  private refCounter = 0;
  private opCounter = 0;
  private totalStagedNodes = 0;

  constructor(private readonly maxStagedNodes: number) {}

  allocateTempRef(prefix: string): string {
    this.refCounter += 1;
    const ref = `$tmp:${prefix}:${this.refCounter}`;
    this.knownTempRefs.add(ref);
    return ref;
  }

  hasTempRef(tempRef: string): boolean {
    return this.knownTempRefs.has(tempRef);
  }

  stage(
    op: Omit<AIStagedOperation, 'id'>
  ): { readonly ok: true; readonly operationId: string } | { readonly ok: false; readonly reason: string } {
    const addedNodes = op.tempRefs.length;
    if (this.totalStagedNodes + addedNodes > this.maxStagedNodes) {
      return {
        ok: false,
        reason: `单轮暂存节点数超过上限 (${this.maxStagedNodes})`
      };
    }
    this.opCounter += 1;
    const id = `op_${this.opCounter}`;
    this.operations.push({ ...op, id });
    for (const ref of op.tempRefs) this.knownTempRefs.add(ref);
    this.totalStagedNodes += addedNodes;
    return { ok: true, operationId: id };
  }

  get isEmpty(): boolean {
    return this.operations.length === 0;
  }

  getSummary(): readonly AIPlanSummaryItem[] {
    return this.operations.map((op) => ({
      toolName: op.toolName,
      label: op.label,
      kind: op.kind,
      tempRefs: op.tempRefs
    }));
  }

  getAllPreconditions(): readonly AIPlanPrecondition[] {
    const list: AIPlanPrecondition[] = [];
    for (const op of this.operations) {
      for (const p of op.preconditions) list.push(p);
    }
    return list;
  }

  /**
   * 同步执行全部暂存操作（由宿主包裹在单个 document.batch() 内调用）。
   * 任一操作抛错会向调用方抛出，触发 document.batch() 整体回滚。
   */
  applyAll(): readonly string[] {
    const resolver = createResolver();

    const appliedIds: string[] = [];
    for (const op of this.operations) {
      const ids = op.apply(resolver);
      for (const id of ids) appliedIds.push(id);
    }
    return appliedIds;
  }

  /**
   * 将暂存计划展开为共享同一临时引用解析器的有序微步执行函数数组，供渐进式逐批落画布使用。
   */
  createProgressiveSteps(canvas?: Pick<AICanvasPort, 'verifyPreconditions'>): readonly (() => readonly string[])[] {
    const resolver = createResolver();

    const steps: (() => readonly string[])[] = [];
    for (const op of this.operations) {
      // 每一步只复核所属操作的依赖，已完成操作的旧快照不再参与后续判断。
      const actions = op.progressiveSteps?.length ? op.progressiveSteps : [op.apply];
      for (const action of actions)
        steps.push(() => {
          if (canvas && op.preconditions.length) {
            const check = canvas.verifyPreconditions(op.preconditions);
            if (!check.ok) throw new Error(check.conflicts.join('；'));
          }
          return action(resolver);
        });
    }
    return steps;
  }

  clear(): void {
    this.operations.length = 0;
    this.knownTempRefs.clear();
    this.totalStagedNodes = 0;
  }
}

function createResolver(): AITempRefResolver {
  const refMap = new Map<string, string>();
  return {
    resolve: (ref: string) => refMap.get(ref) ?? (ref.startsWith('$tmp:') ? undefined : ref),
    register: (tempRef: string, realId: string) => {
      refMap.set(tempRef, realId);
    }
  };
}
