import { freeze, isDraft, setAutoFreeze } from 'immer';
import SharedLib, { type TopLevelClient } from 'shared-lib';

// During development, changing the state in any other way than with GlobalState._edit throws an error. Not in production, because there
// the user is better off if the app keeps going.
const FREEZE = import.meta.env.DEV;
setAutoFreeze(FREEZE);

/**
 * Wrapper of jsonState so that reference to that jsonState can be shared between consumers (like between state and state-index)
 */
export default class StateContainer {
  private _state!: TopLevelClient;
  /** Goes up when the state is replaced by something else, e.g. what's in storage, but not when it's edited */
  replaceCount = 0;

  constructor(stateJson: TopLevelClient) {
    if (!SharedLib.commonUtils.isObject(stateJson)) {
      throw new Error(
        'This should be a state object, not a string or anything else'
      );
    }
    this.set(stateJson);
  }

  set(stateJson: TopLevelClient): void {
    // TODO: schema check here??
    this.replaceCount++;
    this.setEdited(stateJson);
  }

  setEdited(stateJson: TopLevelClient): void {
    this._state =
      FREEZE && !isDraft(stateJson) ? freeze(stateJson, true) : stateJson;
  }

  get(): TopLevelClient {
    return this._state;
  }
}
