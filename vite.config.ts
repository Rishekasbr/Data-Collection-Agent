import react from '@vitejs/plugin-react'
import { defineConfig, loadEnv } from 'vite'
import { createAppConfig } from './src/config.ts'

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const config = createAppConfig(env);
  const groqApiKey = (env.GROQ_API_KEY || '').trim();
  const groqModel = (env.GROQ_MODEL || '').trim() || 'openai/gpt-oss-20b';
  const parsedMaxCells = Number.parseInt((env.GROQ_MAX_CELLS_PER_RUN || '').trim(), 10);
  const groqMaxCells = Number.isInteger(parsedMaxCells) && parsedMaxCells > 0 ? parsedMaxCells : 5000;

  const proxy = {
    '/api-agents': {
      target: 'https://api.agents.snsihub.ai',
      changeOrigin: true,
      secure: true,
      rewrite: (path: string) => path.replace(/^\/api-agents/, ''),
      timeout: config.webhookTimeoutMs,
      proxyTimeout: config.webhookTimeoutMs,
    },
    '/groq': {
      target: 'https://api.groq.com',
      changeOrigin: true,
      secure: true,
      rewrite: (path: string) => path.replace(/^\/groq/, '/openai/v1'),
      headers: groqApiKey ? { Authorization: `Bearer ${groqApiKey}` } : undefined,
    },
  };

  return {
    plugins: [react()],
    define: {
      __GROQ_CONFIG__: JSON.stringify({
        configured: Boolean(groqApiKey),
        model: groqModel,
        maxCells: groqMaxCells,
      }),
    },
    server: {
      strictPort: true,
      proxy,
    },
    preview: {
      strictPort: true,
      proxy,
    },
  };
})
