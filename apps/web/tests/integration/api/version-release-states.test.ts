import { afterEach, describe, expect, it, vi } from 'vitest'
import { http, HttpResponse } from 'msw'
import { server } from '@/tests/mocks/server'
import { GET } from '@/app/api/version/route'
import packageJson from '@/package.json'

// The first fetch of a worker loads the HTTP stack, which has taken seconds on
// a loaded machine: that is not a failure of the code under test.
vi.setConfig({ testTimeout: 20_000 })

const LATEST =
  'https://api.github.com/repos/lawalletio/lawallet-nwc/releases/latest'
const RELEASES = 'https://github.com/lawalletio/lawallet-nwc/releases'
const CURRENT = packageJson.version
const [MAJOR, MINOR, PATCH] = CURRENT.split('.').map(Number)

/** What an instance reports when it cannot learn the latest release. */
const UNKNOWN = {
  currentVersion: CURRENT,
  latestVersion: null,
  releaseUrl: RELEASES,
  updateAvailable: false
}

function githubAnswers(body: unknown, status = 200) {
  const seen: Request[] = []
  server.use(
    http.get(LATEST, ({ request }) => {
      seen.push(request)
      return HttpResponse.json(body as never, { status })
    })
  )
  return seen
}

async function version() {
  const response = await GET()
  expect(response.status).toBe(200)
  return response.json()
}

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('GET /api/version', () => {
  it('announces a newer release with its page', async () => {
    const tag = `v${MAJOR + 1}.0.0`
    githubAnswers({ tag_name: tag, html_url: `${RELEASES}/tag/${tag}` })

    expect(await version()).toEqual({
      currentVersion: CURRENT,
      latestVersion: tag,
      releaseUrl: `${RELEASES}/tag/${tag}`,
      updateAvailable: true
    })
  })

  it.each([
    ['a later patch', `${MAJOR}.${MINOR}.${PATCH + 1}`, true],
    ['a later minor', `v${MAJOR}.${MINOR + 1}.0`, true],
    ['a later major with a pre-release suffix', `v${MAJOR + 1}.0.0-rc.1`, true],
    ['the running version', `v${CURRENT}`, false],
    ['an older major with a higher minor and patch', '0.99.99', false],
    ['a tag that is not a version', 'nightly', false]
  ])('compares %s against the running version', async (_, tag, expected) => {
    githubAnswers({ tag_name: tag, html_url: `${RELEASES}/tag/${tag}` })

    const body = await version()
    expect(body.latestVersion).toBe(tag)
    expect(body.updateAvailable).toBe(expected)
  })

  it('reports no update and the releases page for a release without a tag or link', async () => {
    githubAnswers({ name: 'draft' })

    expect(await version()).toEqual(UNKNOWN)
  })

  it('answers with the running version, not an error, when GitHub rate-limits the instance', async () => {
    githubAnswers({ message: 'API rate limit exceeded' }, 403)

    expect(await version()).toEqual(UNKNOWN)
  })

  it('answers with the running version when GitHub cannot be reached', async () => {
    server.use(http.get(LATEST, () => HttpResponse.error()))

    expect(await version()).toEqual(UNKNOWN)
  })

  it('answers with the running version when GitHub returns something that is not JSON', async () => {
    server.use(
      http.get(LATEST, () => HttpResponse.text('<html>Bad gateway</html>'))
    )

    expect(await version()).toEqual(UNKNOWN)
  })

  it('asks GitHub anonymously unless a token is configured', async () => {
    vi.stubEnv('GITHUB_TOKEN', '')
    const seen = githubAnswers({ tag_name: `v${CURRENT}` })
    await version()

    vi.stubEnv('GITHUB_TOKEN', 'ghp_test')
    await version()

    expect(seen.map(request => request.headers.get('authorization'))).toEqual([
      null,
      'Bearer ghp_test'
    ])
    // The instance's own address or version never goes to GitHub.
    expect(seen[0].headers.get('user-agent')).toBe('lawallet-nwc-version-check')
    expect(new URL(seen[0].url).search).toBe('')
  })
})
