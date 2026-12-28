import { RootlyApi } from '@rootly/backstage-plugin-common';

/**
 * RootlyApi looks up the owner team by name and carries on without an owner when
 * that lookup fails. This remembers the failure so the sync is not treated as complete.
 */
export class SyncClient extends RootlyApi {
  teamLookupFailed = false;

  async getTeams(
    ...args: Parameters<RootlyApi['getTeams']>
  ): ReturnType<RootlyApi['getTeams']> {
    try {
      return await super.getTeams(...args);
    } catch (error) {
      this.teamLookupFailed = true;
      throw error;
    }
  }
}
