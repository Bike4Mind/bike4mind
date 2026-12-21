import type { ICompletionOptionTools } from '@bike4mind/llm-adapters';
import type { ICliFeatureModule, FeatureCommand } from './ICliFeatureModule.js';
import type { WebSocketConnectionManager } from '../ws/WebSocketConnectionManager.js';
import type { ToolSource } from '../tools/gateway/toolDescriptor.js';
import { logger } from '../utils/Logger.js';

/** Where a feature module came from; its tools' catalog descriptors carry it (gateFeatureTools.ts). */
export type FeatureModuleSource = Extract<ToolSource, { kind: 'builtin-module' | 'plugin' }>;

export type FeatureTool = {
  tool: ICompletionOptionTools;
  source: FeatureModuleSource;
};

/**
 * Manages the lifecycle of opt-in CLI feature modules.
 *
 * Created during bootstrap, modules are conditionally registered based on config,
 * then the registry's outputs are fed into tool generation and prompt building.
 */
export class FeatureModuleRegistry {
  private readonly modules: ICliFeatureModule[] = [];
  private readonly sources = new Map<ICliFeatureModule, FeatureModuleSource>();

  /**
   * Register a feature module. `source` defaults to the least-trusted kind, a plugin, so a
   * caller that forgets it cannot widen what the module's tools may do.
   */
  register(
    module: ICliFeatureModule,
    source: FeatureModuleSource = { kind: 'plugin', packageName: module.name }
  ): void {
    if (this.modules.some(m => m.name === module.name)) {
      throw new Error(`Feature module '${module.name}' is already registered`);
    }
    this.modules.push(module);
    this.sources.set(module, source);
  }

  /** Run a per-module accessor, skipping (with a warning) any module that throws. */
  private collectPerModule<T>(what: string, fn: (m: ICliFeatureModule) => T[]): T[] {
    // The load-time probe (findModuleProblem) catches methods that throw on the
    // first call, but these accessors run on every render / rebuild, so a
    // method that diverges later must not crash the caller either.
    const out: T[] = [];
    for (const module of this.modules) {
      try {
        out.push(...fn(module));
      } catch (error) {
        logger.warn(
          `[feature:${module.name}] ${what} threw: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
    return out;
  }

  /** Collect all tools from all registered modules */
  getAllTools(): ICompletionOptionTools[] {
    return this.collectPerModule('getTools', m => m.getTools());
  }

  /** Every module tool paired with the module's source, for the permission gateway. */
  getAllToolsWithSource(): FeatureTool[] {
    return this.collectPerModule('getTools', m => {
      const source = this.sources.get(m) ?? { kind: 'plugin', packageName: m.name };
      return m.getTools().map(tool => ({ tool, source }));
    });
  }

  /** Get all tool names from all registered modules */
  getAllToolNames(): string[] {
    return this.getAllTools().map(t => t.toolSchema.name);
  }

  /** Build combined system prompt section from all modules */
  getSystemPromptSections(): string {
    const sections = this.collectPerModule('getSystemPromptSection', m => [m.getSystemPromptSection()]).filter(
      s => s.length > 0
    );

    return sections.length > 0 ? '\n\n' + sections.join('\n\n') : '';
  }

  /** Register all WS handlers from all modules */
  registerAllWsHandlers(wsManager: WebSocketConnectionManager): void {
    // A plugin hook must never crash the caller (bootstrap / hot-reload); these
    // run outside any per-plugin guard and can't be probed at load time because
    // they have side effects. Isolate each module's throw.
    for (const module of this.modules) {
      try {
        module.registerWsHandlers?.(wsManager);
      } catch (error) {
        logger.warn(
          `[feature:${module.name}] registerWsHandlers threw: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
  }

  /** Collect all slash commands from all registered modules */
  getAllCommands(): FeatureCommand[] {
    return this.collectPerModule('getCommands', m => m.getCommands?.() ?? []);
  }

  /** Try to execute a slash command. Returns true if handled. */
  executeCommand(name: string, args: string[]): boolean {
    for (const module of this.modules) {
      // getCommands() itself can throw late (state-dependent), and this runs
      // inside the un-guarded handleCommand dispatch - isolate it per-module
      // like every other accessor so one plugin can't crash dispatch.
      let command: FeatureCommand | undefined;
      try {
        command = (module.getCommands?.() ?? []).find(c => c.name === name);
      } catch (error) {
        logger.warn(
          `[feature:${module.name}] getCommands threw during dispatch: ${error instanceof Error ? error.message : String(error)}`
        );
        continue;
      }
      if (command) {
        // A throwing (or rejecting) plugin command is handled-but-failed, not
        // unhandled: swallow so it can't take down the dispatch loop or surface
        // as an unhandled rejection.
        try {
          void Promise.resolve(command.execute(args)).catch(error => {
            logger.warn(
              `[feature:${module.name}] command '${name}' failed: ${error instanceof Error ? error.message : String(error)}`
            );
          });
        } catch (error) {
          logger.warn(
            `[feature:${module.name}] command '${name}' threw: ${error instanceof Error ? error.message : String(error)}`
          );
        }
        return true;
      }
    }
    return false;
  }

  /** Cleanup all modules */
  disposeAll(): void {
    for (const module of this.modules) {
      try {
        module.dispose?.();
      } catch (error) {
        logger.warn(
          `[feature:${module.name}] dispose threw: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
  }

  /** Get names of all registered modules */
  getModuleNames(): string[] {
    return this.modules.map(m => m.name);
  }

  /** Check if any modules are registered */
  get hasModules(): boolean {
    return this.modules.length > 0;
  }
}
