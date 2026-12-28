import { it, describe, expect } from 'vitest';
import SharedLib from 'shared-lib';
import { getPageWrapper } from './test-helpers';
import { getGlobalState } from 'state';
import { setRoute } from 'actions/route';

describe('[UI] Signup', () => {
  it('is logged in after signing up, and uploads what was entered before', async () => {
    const state = getGlobalState();
    const requests = [];
    state._request = async (_method, url, body, _c, _t, isAuthRequest) => {
      if (url === 'server/sync/tree') return { status: 404 };
      requests.push({ url, body: JSON.parse(body) });
      const status = url === 'server/account/signup' ? 204 : 200;
      state.setStatusBasedOnHttpResponse(status, isAuthRequest);
      const checksum = SharedLib.commonUtils.getHash(state.getLocalState());
      return { status, body: { checksum } };
    };
    state.scheduleSync = () => {};
    state.addTeam('Before signing up');

    const { wrapper } = getPageWrapper();
    setRoute('/menu/signup');
    await expect.poll(() => document.getElementById('email')).toBeTruthy();
    for (const [id, value] of [
      ['email', 'a@b.c'],
      ['password', 'pizza'],
      ['password-confirm', 'pizza'],
    ]) {
      document.getElementById(id).value = value;
    }
    wrapper.find('#submit').hostNodes().simulate('click');
    await expect.poll(() => requests.length).toEqual(2);
    await expect.poll(() => state.isSessionValid()).toEqual(true);

    expect(requests[1].url).toEqual('server/sync');
    expect(JSON.stringify(requests[1].body)).toContain('Before signing up');
    setRoute('/menu');
    await expect.poll(() => wrapper.find('#logout').exists()).toEqual(true);
    expect(wrapper.find('#login').exists()).toEqual(false);
  });
});
