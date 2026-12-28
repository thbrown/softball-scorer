import { it, describe, expect, vi, beforeEach, afterEach } from 'vitest';
import network from 'network';

describe('Large uploads', () => {
  let xhr;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal(
      'XMLHttpRequest',
      class {
        upload = {};
        setRequestHeader() {}
        open() {}
        send() {
          xhr = this;
        }
        abort = vi.fn();
        finish(status, responseText) {
          Object.assign(this, { status, responseText });
          this.onload();
          this.onloadend();
        }
      }
    );
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  const send = (onProgress) =>
    network.request('POST', 'server/sync', '{}', undefined, 1000, onProgress);

  it('can take longer than the timeout, as long as something is sent', async () => {
    const progress = [];
    const response = send((bytes) => progress.push(bytes));
    for (let i = 1; i <= 5; i++) {
      vi.advanceTimersByTime(900);
      xhr.upload.onprogress({ loaded: i });
    }
    xhr.finish(200, '{"a":1}');
    expect(await response).toEqual({ status: 200, body: { a: 1 } });
    expect(progress).toEqual([1, 2, 3, 4, 5]);
  });

  it('fail if nothing happens for too long, or the connection is lost', async () => {
    const stuck = expect(send(() => {})).rejects.toThrow('timed out');
    vi.advanceTimersByTime(1100);
    await stuck;
    expect(xhr.abort).toHaveBeenCalled();

    const lost = expect(send(() => {})).rejects.toThrow('went wrong');
    xhr.onerror();
    await lost;
  });

  it('return the status if the response is not JSON', async () => {
    const response = send(() => {});
    xhr.finish(502, '<html>');
    expect(await response).toEqual({ status: 502, body: undefined });
  });
});
