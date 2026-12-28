import { it, describe, expect, vi } from 'vitest';
import { getPageWrapper } from './test-helpers';
import { setRoute } from 'actions/route';

describe('[UI] Menu', () => {
  it('shows which version of the app this is', async () => {
    vi.stubEnv('VITE_APP_VERSION', 'abc1234 (2026-12-28)');
    const { wrapper } = getPageWrapper();
    setRoute('/menu');
    await expect.poll(() => wrapper.find('#version').exists()).toEqual(true);
    expect(wrapper.find('#version').text()).toEqual(
      'Version abc1234 (2026-12-28)'
    );
    vi.unstubAllEnvs();
  });
});
