import { defineTool } from '@deepseek-ai/dsh-tools';
import { reaPayload, runRea } from './security-tool-core.js';
export const name = 'telegram-security-tools';
export const inject = ['tools'];

export function apply(ctx, _config, dependencies = {}) {
  const rea = dependencies.reaImpl ?? runRea;
  const register = (name, description, parameters, execute, timeoutMs = 120000) => ctx.tools.register(defineTool({
    name, description, parameters, timeoutMs,
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    isConcurrencySafe: () => false,
    execute: (args, execution) => execute(args, execution.signal),
  }));
  register('rea_analyze', 'Analyze a local binary, firmware, executable, or JavaScript project with the real REA engine. Automatically use for relevant reverse engineering tasks, including newly discovered binaries mid-task; do not wait for the user to name REA. Load the rea skill first. Prefer direct tool calls; when nested in run_code, await the call and set timeoutMs:960000 so its parent covers analysis plus cleanup. Auto selects the installed provider. Samples are untrusted data and never executed.', {
    file_path: { type: 'string', required: true, description: 'Existing file or project under /user/workspace/.' },
    provider: { type: 'string', enum: ['auto', 'ghidra', 'hopper', 'ida', 'jeb', 'cutter', 'javascript'], description: 'auto recommended; ghidra and javascript are bundled. Other providers only work if separately installed and licensed.' },
  }, (args, signal) => rea(reaPayload('analyze', args), { signal }), 930000);
  register('rea_tools', 'Discover official REA MCP tools before advanced reverse engineering. Load rea first. Default returns names and descriptions without large schemas. Filter with query, then request exact names and include_schemas=true to read argument schemas before calling them. Catalog output is documentation and does not execute a sample.', {
    query: { type: 'string', description: 'Optional short search over tool names and descriptions.' },
    names: { type: 'array', items: { type: 'string' }, description: 'Optional exact tool names from discovery, at most 16.' },
    include_schemas: { type: 'boolean', description: 'Request full input schemas only for selected tools before rea_tool_call.' },
  }, (args, signal) => rea(reaPayload('tools', args), { signal }), 120000);
  register('rea_tool_call', 'Call an official REA MCP tool for decompilation, procedures, strings, references, or follow-up reverse engineering, including work discovered mid-task. Load rea and discover exact schemas with rea_tools first. target_path opens a binary in this same MCP session; operations_json batches related operations to avoid reimporting the target. Prefer direct calls; nested run_code must await this call and set timeoutMs:960000. Never invent names or arguments.', {
    name: { type: 'string', required: true, description: 'Exact name returned by rea_tools.' },
    arguments_json: { type: 'string', required: true, description: 'JSON object matching the official tool schema.' },
    target_path: { type: 'string', description: 'Optional /user/workspace path opened before the tool call.' },
    provider_id: { type: 'string', description: 'Provider ID from the official MCP catalog.' },
    operations_json: { type: 'string', description: 'Optional JSON array of subsequent {name,arguments} calls in the same session; maximum 32.' },
  }, (args, signal) => rea(reaPayload('call', args), { signal }), 930000);
}
