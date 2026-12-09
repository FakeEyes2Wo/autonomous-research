import { AutoResearchService } from './service/autoresearch-service.js'
import { SubagentRoleAgentProvider, type SubagentProviderOptions } from './providers/subagent-provider.js'
import { createExperimentRunTool, createPaperPipelineResumeTool, createResearchRunTool, createProjectPaperRunTool, figureApiTest, paperPipelineLastRun, paperPipelineStatus, projectSettingsGet, projectSettingsSave, researchActionFinish, researchActionStart, researchEvidenceAdd, researchHypothesisAdd, researchObservationRead, researchTreeQuery, researchVerifiedReceipt } from './tools/index.js'
import { loadState } from './core/state.js'
import { loadProjectSecrets, loadProjectSettings } from './settings/project-settings.js'
import type { HumanOpenRequest, HumanReviewAnswer, HumanReviewer, HumanReviewRequest } from './core/human-review.js'
import { writeAutoMode } from './session/auto-mode.js'
import type { Context } from '@deepseek-ai/cordis'
import { installRequestAccounting } from './providers/request-accounting.js'
import { bindToolWorkspacePaths } from './tools/workspace-paths.js'
import { createStartupTools } from './tools/startup.js'
import { createCleanupTools } from './cleanup/tools.js'
import type { SessionStore } from '@deepseek-ai/dsh-session'
import { createLocalExperimentRuntime, type LocalExperimentConfig } from './runtime/local-authority.js'

export interface AutoResearchPluginConfig { localExperiments?: LocalExperimentConfig }
export type { PaperOptions } from './paper/context.js'
export type { PaperArtifactBinding, PaperReviewResult, PaperReviewVerdict, PaperReviewBudget, PaperFinalGate } from './paper/review-protocol.js'
export { runPaperPipeline } from './paper/pipeline.js'
export { preparePaperLayout, inspectPaperPdf, compilePaper } from './paper/index.js'
export type { PaperLayoutProfile, PaperLayoutGeometryInput, PreparedPaperLayout, PaperPdfInspection, CompileResult } from './paper/index.js'

export const name = 'autoresearch'
export const inject = ['tools', 'subagents', 'commands', 'userQuestions', 'llm', 'attachments']

interface DshCommandInvocation {
  readonly rawInput: string
}

interface DshCommandResult {
  readonly kind: 'success' | 'error'
  readonly text?: string
}

interface DshCommandRegistry {
  register(def: {
    readonly name: string
    readonly description: string
    readonly handler: (invocation: DshCommandInvocation) => DshCommandResult | Promise<DshCommandResult>
  }): unknown
}

interface DshUserQuestionAnswer {
  readonly id: string
  readonly selected: string[]
  readonly custom?: string
}

interface DshUserQuestions {
  ask(request: {
    questions: Array<{
      id: string
      question: string
      header?: string
      options?: Array<{ label: string; description?: string }>
      multiSelect?: boolean
    }>
    agent?: unknown
    signal: AbortSignal
  }): Promise<{ answers: DshUserQuestionAnswer[] }>
}

export function apply(ctx: {
  tools: { register(def: unknown): unknown }
  subagents: unknown
  commands: DshCommandRegistry
  userQuestions: DshUserQuestions
  on: Context['on']
  llm: unknown
  attachments?: SubagentProviderOptions['attachments']
  sessions?: Pick<SessionStore, 'get'>
  provide(name: string, service: unknown): unknown
}, config: AutoResearchPluginConfig = {}): void {
  installRequestAccounting(ctx as unknown as Context)
  const provider = new SubagentRoleAgentProvider(ctx.subagents as never, {
    context: ctx as unknown as Pick<Context, 'on'>,
    repairToolFilter: { allow: [] },
    attachments: ctx.attachments,
    llm: ctx.llm as SubagentProviderOptions['llm'],
  })
  // DSH 0.2.1 dropped the subagent start-time `toolFilter`. Apply the same
  // role policy as a scoped restriction in the child's creation window.
  ctx.on('agent/created', (payload) => {
    provider.restrictAgent(payload.agent)
    return undefined
  })

  const reviewer: HumanReviewer = {
    async ask(request: HumanReviewRequest, signal: AbortSignal, agent?: unknown): Promise<HumanReviewAnswer> {
      const answer = await ctx.userQuestions.ask({
        questions: [
          {
            id: 'verdict',
            question: request.title,
            header: `Human Review — ${request.gate}`,
            options: [
              { label: 'approve', description: 'Continue the loop as-is.' },
              { label: 'revise', description: 'Pause and apply the feedback written below.' },
              { label: 'reject', description: 'Stop this run and write the failure report.' },
            ],
          },
          {
            id: 'feedback',
            question: 'If you chose revise, write the required changes. Leave empty otherwise.',
            header: 'Review feedback',
          },
        ],
        ...(agent ? { agent } : {}),
        signal,
      })
      const verdictAnswer = answer.answers.find((a) => a.id === 'verdict')
      const feedbackAnswer = answer.answers.find((a) => a.id === 'feedback')
      const selected = verdictAnswer?.selected[0] ?? verdictAnswer?.custom ?? ''
      const feedback = feedbackAnswer?.custom?.trim() || undefined
      if (selected === 'reject') return { verdict: 'reject', feedback }
      if (selected === 'revise' || feedback) return { verdict: 'revise', feedback }
      return { verdict: 'approve', feedback }
    },
    async askOpen(request: HumanOpenRequest, signal: AbortSignal, agent?: unknown): Promise<string | undefined> {
      const answer = await ctx.userQuestions.ask({
        questions: [{
          id: 'open',
          question: request.title,
          header: 'Human Input',
        }],
        ...(agent ? { agent } : {}),
        signal,
      })
      return answer.answers[0]?.custom?.trim() || undefined
    },
  }

  const localGrant = config.localExperiments ? structuredClone(config.localExperiments) : undefined
  const experimentRuntimeForProject = localGrant ? (projectDir: string) => createLocalExperimentRuntime(localGrant, projectDir) : undefined
  const service = new AutoResearchService(provider, { reviewer, experimentRuntimeForProject })
  const startup = createStartupTools((agentId) => ctx.sessions?.get(agentId)?.header.cwd)
  const cleanupTools = createCleanupTools()
  ctx.provide('autoresearch', service)

  ctx.commands.register({
    name: 'auto',
    description: 'Toggle autoresearch auto mode: /auto skips all human review gates, /auto on forces auto, /auto off restores human review.',
    async handler(invocation) {
      const input = invocation.rawInput.trim().toLowerCase()
      const next = input === 'off' ? false : true
      const enabled = await writeAutoMode(next)
      return { kind: 'success', text: enabled ? 'Autoresearch auto mode ON: human review gates will be skipped.' : 'Autoresearch auto mode OFF: human review gates are active.' }
    },
  })

  ctx.commands.register({
    name: 'auto_research',
    description: 'AutoResearch mode help/status/config. Examples: /auto_research, /auto_research config <projectDir>, /auto_research status <runDir>.',
    async handler(invocation) {
      const raw = invocation.rawInput.trim()
      const lower = raw.toLowerCase()
      if (lower.startsWith('config')) {
        const projectDir = raw.slice('config'.length).trim() || process.cwd()
        const settings = await loadProjectSettings(projectDir)
        const secrets = await loadProjectSecrets(projectDir)
        return {
          kind: 'success',
          text: [
            `# AutoResearch Project Config`,
            '',
            `projectDir: ${projectDir}`,
            `paperExploration: ${JSON.stringify(settings.paperExploration, null, 2)}`,
            `figureApi: ${JSON.stringify({ ...settings.figureApi, apiKey: secrets.figureApiKey ? '****' : undefined }, null, 2)}`,
            `model: ${JSON.stringify(settings.model, null, 2)}`,
            `experiment: ${JSON.stringify(settings.experiment, null, 2)}`,
          ].join('\n'),
        }
      }
      if (lower.startsWith('status')) {
        const runDir = raw.slice('status'.length).trim()
        if (!runDir) return { kind: 'error', text: 'Usage: /auto_research status <runDir>' }
        const state = await loadState(runDir)
        return { kind: 'success', text: state ? JSON.stringify(state, null, 2) : 'no run state found' }
      }
      return {
        kind: 'success',
        text: [
          '# AutoResearch Mode',
          '',
          'Usage:',
          '  /auto_research config <projectDir>    show project settings',
          '  /auto_research status <runDir>        show run state',
          '',
          'Tools:',
          '  research_prepare                     route a task or verify project-scoped recovery',
          '  project_paper_run                    explore an existing project and validate a paper',
          '  research_run                         full research loop',
          '  experiment_run                       standalone experiment',
          '  project_settings_get/save            project config',
          '  figure_api_test                      test external figure API',
          '  paper_pipeline_status/last_run/resume',
        ].join('\n'),
      }
    },
  })

  for (const tool of [
    startup.prepare,
    researchHypothesisAdd,
    researchActionStart,
    researchActionFinish,
    researchEvidenceAdd,
    researchTreeQuery,
    researchObservationRead,
    researchVerifiedReceipt,
    cleanupTools.status,
    cleanupTools.abandon,
    createExperimentRunTool(provider, experimentRuntimeForProject),
    projectSettingsGet,
    projectSettingsSave,
    figureApiTest,
    paperPipelineStatus,
    paperPipelineLastRun,
    createPaperPipelineResumeTool(service),
    createResearchRunTool(service),
    createProjectPaperRunTool(service),
  ]) {
    ctx.tools.register(bindToolWorkspacePaths(startup.track(tool), (agentId) => ctx.sessions?.get(agentId)?.header.cwd))
  }
}

export { AutoResearchService } from './service/autoresearch-service.js'
export { ResearchRunner } from './service/runner.js'
export { runExperimentTask } from './experiment/runner.js'
export * from './experiment/task-graph.js'
export * from './experiment/runtime-adapter.js'
export * from './experiment/artifact-manifest.js'
export type { ExperimentDependencies, ExperimentRunRequest, ExperimentRunResult } from './experiment/runner.js'
export { ResearchTree } from './core/research-tree.js'
export * from './settings/project-settings.js'
export * from './core/types.js'
export * from './core/human-review.js'
export * from './security/index.js'
export * from './export/evidence-chain.js'
export * from './research/index.js'
export * from './memory/index.js'
export * from './research-context/index.js'
export * from './capabilities/index.js'
export type { FailureReportImport } from './service/failure-import.js'
