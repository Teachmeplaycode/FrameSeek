// The other suites reserve 5199. A phone-sized WebKit viewport is not a physical phone.
import p1 from './p1.config.mjs'

const port = '5217'
const baseURL = 'http://localhost:' + port
export default {
  ...p1,
  testMatch: 'agent-p2.spec.js',
  outputDir: p1.outputDir.replace('agent-356-p1', 'agent-356-p2'),
  use: { ...p1.use, baseURL },
  projects: p1.projects.map(p => ({ ...p, use: { ...p.use, baseURL } })),
  webServer: { ...p1.webServer, url: baseURL, env: { ...p1.webServer.env, WEB_PORT: port } },
}
