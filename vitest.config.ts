import { defineConfig, configDefaults } from 'vitest/config'

// Git submodules under vendor/ (CodeWhale, DeepSeek-Reasonix) ship their own
// test files. They are reference source for our providers, not part of this
// project's suite, so keep vitest from discovering and running them.
export default defineConfig({
  test: {
    exclude: [...configDefaults.exclude, 'vendor/**'],
  },
})
