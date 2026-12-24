// 原生 Gemini App 供应商（移植自 ShawTim/gemini-app2api 与
// 50ways2sayhard/magpie-gemini-app 的 lib/core，MIT，见同目录 LICENSE）。
//
// 与上游的区别：provider id 用我们自己的 `gemini-web`，不再依赖网关或别人的插件。

import {
  BASE_URL,
  SUBSCRIPTION_LABELS,
  buildConfigModels,
  buildProviderModels,
} from './lib/constants.mjs'
import { createGeminiFetch } from './lib/fetch.mjs'
import {
  createOAuthMethods,
  detectSubscriptionTier,
  dynamicHttp2Connect,
  refreshOAuthCredential,
} from './lib/oauth.mjs'
import { createUsageHandler } from './lib/usage.mjs'
import { IMAGE_MODELS, handleImageGeneration } from './lib/images.mjs'

export const PROVIDER_ID = 'gemini-desktop'
export const PROVIDER_NAME = 'Gemini Desktop'

// 上游明确拒绝的模型（MODEL_DOWNGRADE_REJECTED）记下来，24 小时内不再列给 agent。
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const UNAVAILABLE_FILE = join(homedir(), '.cache', 'gemini-desktop', 'gemini-web-unavailable.json')
const UNAVAILABLE_TTL_MS = 24 * 60 * 60 * 1000

function readUnavailable() {
  try {
    const all = JSON.parse(readFileSync(UNAVAILABLE_FILE, 'utf8'))
    const out = {}
    for (const [id, v] of Object.entries(all)) {
      if (v && Date.now() - (v.at || 0) < UNAVAILABLE_TTL_MS) out[id] = v
    }
    return out
  } catch {
    return {}
  }
}

export function markUnavailable(modelId, reason = '') {
  if (!modelId) return
  try {
    const all = readUnavailable()
    all[modelId] = { at: Date.now(), reason: String(reason).slice(0, 200) }
    mkdirSync(dirname(UNAVAILABLE_FILE), { recursive: true })
    writeFileSync(UNAVAILABLE_FILE, JSON.stringify(all, null, 1))
  } catch {}
}

function modelFromInit(init) {
  try {
    const b = JSON.parse(typeof init?.body === 'string' ? init.body : '{}')
    return b && b.model ? String(b.model) : ''
  } catch {
    return ''
  }
}

const CLOAK_SHEET_OPTION = {
  key: 'cloak_sheet',
  label: 'Work around Gemini "sheet" stall',
  labels: { zh: '绕过 Gemini "sheet" 词卡死问题' },
  description:
    'Insert a zero-width space into standalone "sheet" words to prevent Google ProcessQuery from hanging.',
  descriptions: { zh: '在提示词里给独立的 "sheet" 插入零宽空格，避免上游卡死。' },
  default: true,
}

export const GeminiWebPlugin = async (input = {}) => {
  const client = input?.client
  const getOption = (key) => input?.magpie?.option?.(PROVIDER_ID, key)

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      cfg.provider[PROVIDER_ID] ??= {
        name: PROVIDER_NAME,
        npm: '@ai-sdk/openai-compatible',
        api: BASE_URL,
        models: {
          ...buildConfigModels(),
          ...Object.fromEntries(Object.entries(IMAGE_MODELS).map(([id, m]) => [id, {
            id, name: m.name, limit: { context: 32768, output: 0 },
            reasoning: false, tool_call: false, attachment: true,
            modalities: { input: ['text', 'image'], output: ['image'] },
            variants: {},
          }])),
        },
      }
    },

    auth: {
      provider: PROVIDER_ID,
      maxConcurrency: 4,
      refreshLead: 5 * 60 * 1000,
      options: [CLOAK_SHEET_OPTION],
      methods: createOAuthMethods(),
      refresh: async (auth) => refreshOAuthCredential(auth),
      usage: createUsageHandler({ client }),
      async loader(getAuth) {
        const base = createGeminiFetch(getAuth, { getOption })
        const wrapped = async (input, init) => {
          const url = typeof input === 'string' ? input : input?.url || ''
          if (/\/images\/generations(?:\?|$)/.test(url)) return handleImageGeneration(getAuth, init)
          const res = await base(input, init)
          if (res && res.status === 403) {
            const model = modelFromInit(init)
            try {
              const text = await res.clone().text()
              if (/MODEL_DOWNGRADE_REJECTED|downgraded or unavailable/i.test(text)) {
                markUnavailable(model, text.slice(0, 160))
              }
            } catch {}
          }
          return res
        }
        return { baseURL: BASE_URL, fetch: wrapped }
      },
    },

    provider: {
      id: PROVIDER_ID,
      async models(_given, { auth, signal } = {}) {
        let tier =
          auth?.type === 'oauth' && typeof auth.subscriptionTier === 'string'
            ? auth.subscriptionTier
            : 'unknown'
        if (
          tier === 'unknown' &&
          auth?.type === 'oauth' &&
          typeof auth.access === 'string' &&
          auth.access
        ) {
          tier = await detectSubscriptionTier(auth.access, {
            signal,
            connect: dynamicHttp2Connect,
          })
          if (tier !== 'unknown') {
            await client?.auth?.set?.({
              path: { id: PROVIDER_ID },
              body: { ...auth, subscriptionTier: tier },
            })
          }
        }
        const models = buildProviderModels(tier)
        if (tier !== 'free') {
          for (const [id, m] of Object.entries(IMAGE_MODELS)) {
            models[id] = {
              id, providerID: PROVIDER_ID, name: m.name, type: 'image', status: 'active',
              api: { id, url: BASE_URL, npm: '@ai-sdk/openai-compatible' },
              headers: {}, options: {},
              limit: { context: 32768, output: 0 },
              capabilities: { temperature: false, reasoning: false, attachment: true, toolcall: false,
                input: { text: true, image: true, audio: false, video: false, pdf: false },
                output: { text: false, image: true, audio: false, video: false, pdf: false }, interleaved: false },
              cost: { input: 0, output: 0, cache: { read: 0, write: 0 } }, release_date: '', variants: {},
            }
          }
        }
        const dead = readUnavailable()
        for (const [id, m] of Object.entries(models)) {
          if (dead[id]) {
            m.status = 'disabled'
            m.note = '上游拒绝（MODEL_DOWNGRADE_REJECTED）'
          }
        }
        return models
      },
    },
  }
}

export const _vendor = { BASE_URL, SUBSCRIPTION_LABELS }
export default GeminiWebPlugin
