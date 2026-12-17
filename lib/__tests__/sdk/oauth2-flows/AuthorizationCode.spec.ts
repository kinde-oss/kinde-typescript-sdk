import { getSDKHeader } from '../../../sdk/version';
import * as mocks from '../../mocks';

import {
  type AuthURLOptions,
  AuthorizationCode,
  type AuthorizationCodeOptions,
  type SDKHeaderOverrideOptions,
} from '../../../sdk/oauth2-flows';

import { KindeSDKError, KindeSDKErrorCode } from '../../../sdk/exceptions';
import { generateRandomString } from '../../../sdk/utilities';
import { describe, it, expect, afterEach, vi } from 'vitest';

describe('AuthorizationCode', () => {
  const { sessionManager } = mocks;
  const clientSecret = generateRandomString(50);
  const clientConfig: AuthorizationCodeOptions = {
    authDomain: 'https://local-testing@kinde.com',
    redirectURL: 'https://app-domain.com',
    logoutRedirectURL: 'http://app-domain.com',
    clientId: 'client-id',
  };

  describe('new AuthorizationCode', () => {
    it('can construct AuthorizationCode instance', () => {
      expect(
        () => new AuthorizationCode(clientConfig, 'client-secret')
      ).not.toThrowError();
    });

    it('encodes the logout redirect URL so its own query string is kept', () => {
      const logoutRedirectURL =
        'https://app-domain.com/signed-out?reason=idle&from=app#top';
      const client = new AuthorizationCode(
        { ...clientConfig, logoutRedirectURL },
        clientSecret
      );
      const logoutURL = new URL(client.logoutEndpoint);
      expect(logoutURL.searchParams.get('redirect')).toBe(logoutRedirectURL);
      expect(logoutURL.searchParams.has('from')).toBe(false);
      expect(logoutURL.hash).toBe('');
    });
  });

  describe('createAuthorizationURL()', () => {
    afterEach(async () => {
      await sessionManager.destroySession();
    });

    it('uses default scopes if none is provided in the url options', async () => {
      const client = new AuthorizationCode(clientConfig, clientSecret);
      const authURL = await client.createAuthorizationURL(sessionManager);
      const searchParams = new URLSearchParams(authURL.search);
      expect(searchParams.get('scope')).toBe(AuthorizationCode.DEFAULT_TOKEN_SCOPES);
    });

    it('uses provided scope and audience if given in url options', async () => {
      const expectedScope = 'test-scope';
      const expectedAudience = 'test-audience';
      const testClient = new AuthorizationCode(
        {
          ...clientConfig,
          audience: expectedAudience,
          scope: expectedScope,
        },
        'client-secret'
      );
      const authURL = await testClient.createAuthorizationURL(sessionManager);
      const searchParams = new URLSearchParams(authURL.search);
      expect(searchParams.get('audience')).toBe(expectedAudience);
      expect(searchParams.get('scope')).toMatch('test-scope');
    });

    it('overrides optional url search params if they are provided', async () => {
      const expectedParams: AuthURLOptions = {
        is_create_org: true,
        start_page: 'registration',
        org_code: 'test-org-code',
        org_name: 'test-org-name',
      };

      const client = new AuthorizationCode(clientConfig, clientSecret);
      const authURL = await client.createAuthorizationURL(
        sessionManager,
        expectedParams
      );
      const searchParams = new URLSearchParams(authURL.search);
      Object.entries(expectedParams).forEach(([key, expectedValue]) => {
        expect(searchParams.get(key)).toBe(String(expectedValue));
      });
    });

    it('saves state to session storage again state', async () => {
      const client = new AuthorizationCode(clientConfig, clientSecret);
      const authURL = await client.createAuthorizationURL(sessionManager);
      const searchParams = new URLSearchParams(authURL.search);
      const state = searchParams.get('state');
      const stateKey = AuthorizationCode.STATE_KEY;
      const storedState = (await sessionManager.getSessionItem(stateKey)) as string;
      expect(storedState).toBe(state);
    });

    it('uses provided state to generate authorization URL if given', async () => {
      const expectedState = 'test-app-state';
      const client = new AuthorizationCode(clientConfig, clientSecret);
      const authURL = await client.createAuthorizationURL(sessionManager, {
        state: expectedState,
      });
      const searchParams = new URLSearchParams(authURL.search);
      const state = searchParams.get('state');
      expect(state).toBe(expectedState);
    });

    it('uses same state to generate authorization URL if existing in session', async () => {
      const client = new AuthorizationCode(clientConfig, clientSecret);
      const authURL = await client.createAuthorizationURL(sessionManager);
      const searchParams = new URLSearchParams(authURL.search);
      const firstState = searchParams.get('state');

      const authURL2 = await client.createAuthorizationURL(sessionManager);
      const searchParams2 = new URLSearchParams(authURL2.search);
      const secondState = searchParams2.get('state');

      expect(firstState).toBe(secondState);
    });
  });

  describe('handleRedirectFromAuthDomain()', () => {
    afterEach(async () => {
      mocks.fetchClient.mockClear();
      await sessionManager.destroySession();
    });

    it('throws an error if callbackURL has an error query param', async () => {
      const callbackURL = new URL(
        `${clientConfig.redirectURL}?state=state&code=code&error=error`
      );
      await expect(async () => {
        const client = new AuthorizationCode(clientConfig, clientSecret);
        await client.handleRedirectFromAuthDomain(sessionManager, callbackURL);
      }).rejects.toThrow('Authorization server reported an error: error');
      expect(mocks.fetchClient).not.toHaveBeenCalled();
    });

    it('throws an error if auth flow state is not present in session store', async () => {
      const callbackURL = new URL(
        `${clientConfig.redirectURL}?state=state&code=code`
      );

      await expect(async () => {
        const client = new AuthorizationCode(clientConfig, clientSecret);
        await client.handleRedirectFromAuthDomain(sessionManager, callbackURL);
      }).rejects.toThrow(
        'Authentication flow: Received: state | Expected: State not found'
      );
      expect(mocks.fetchClient).not.toHaveBeenCalled();
    });

    it('destroys session when auth-code exchange returns an error', async () => {
      const callbackURL = new URL(
        `${clientConfig.redirectURL}?state=state&code=code`
      );
      await sessionManager.setSessionItem(AuthorizationCode.STATE_KEY, 'state');
      await sessionManager.setSessionItem('access_token', 'stale-access');
      const destroySpy = vi.spyOn(sessionManager, 'destroySession');
      mocks.fetchClient.mockResolvedValue({
        json: () => ({
          error: 'access_denied',
          error_description: 'User denied access',
        }),
      });

      try {
        await expect(async () => {
          const client = new AuthorizationCode(clientConfig, clientSecret);
          await client.handleRedirectFromAuthDomain(sessionManager, callbackURL);
        }).rejects.toThrow('User denied access');
        expect(mocks.fetchClient).toHaveBeenCalled();
        expect(destroySpy).toHaveBeenCalled();
        // destroySession is awaited before throw — session already cleared
        expect(await sessionManager.getSessionItem('access_token')).toBeNull();
      } finally {
        destroySpy.mockRestore();
      }
    });

    it('destroys session when auth-code exchange returns invalid_grant', async () => {
      const callbackURL = new URL(
        `${clientConfig.redirectURL}?state=state&code=code`
      );
      await sessionManager.setSessionItem(AuthorizationCode.STATE_KEY, 'state');
      await sessionManager.setSessionItem('refresh_token', 'existing-refresh');
      const destroySpy = vi.spyOn(sessionManager, 'destroySession');
      mocks.fetchClient.mockResolvedValue({
        json: () => ({
          error: 'invalid_grant',
          error_description: 'Authorization code is invalid',
        }),
      });

      try {
        await expect(async () => {
          const client = new AuthorizationCode(clientConfig, clientSecret);
          await client.handleRedirectFromAuthDomain(sessionManager, callbackURL);
        }).rejects.toThrow('Authorization code is invalid');
        expect(destroySpy).toHaveBeenCalled();
        expect(await sessionManager.getSessionItem('refresh_token')).toBeNull();
      } finally {
        destroySpy.mockRestore();
      }
    });

    it('exchange success does not destroy session', async () => {
      const mockAccessToken = await mocks.getMockAccessToken(
        clientConfig.authDomain
      );
      const mockIdToken = await mocks.getMockIdToken(clientConfig.authDomain);
      const destroySpy = vi.spyOn(sessionManager, 'destroySession');
      mocks.fetchClient.mockResolvedValue({
        json: () => ({
          access_token: mockAccessToken.token,
          refresh_token: 'refresh_token',
          id_token: mockIdToken.token,
        }),
      });

      const callbackURL = new URL(
        `${clientConfig.redirectURL}?state=state&code=code`
      );
      const stateKey = AuthorizationCode.STATE_KEY;
      await sessionManager.setSessionItem(stateKey, 'state');
      const client = new AuthorizationCode(clientConfig, clientSecret);

      try {
        await client.handleRedirectFromAuthDomain(sessionManager, callbackURL);
        expect(mocks.fetchClient).toHaveBeenCalledTimes(1);
        expect(destroySpy).not.toHaveBeenCalled();

        expect(await sessionManager.getSessionItem('access_token')).toBe(
          mockAccessToken.token
        );
        expect(await sessionManager.getSessionItem('refresh_token')).toBe(
          'refresh_token'
        );
        expect(await sessionManager.getSessionItem('id_token')).toBe(
          mockIdToken.token
        );
      } finally {
        destroySpy.mockRestore();
      }
    });
  });

  describe('getToken()', () => {
    afterEach(async () => {
      mocks.fetchClient.mockClear();
      await sessionManager.destroySession();
    });

    it('return an existing token if an unexpired token is available', async () => {
      const mockAccessToken = await mocks.getMockAccessToken(
        clientConfig.authDomain
      );
      await sessionManager.setSessionItem('access_token', mockAccessToken.token);
      const client = new AuthorizationCode(clientConfig, clientSecret);
      const token = await client.getToken(sessionManager);
      expect(token).toBe(mockAccessToken.token);
      expect(mocks.fetchClient).not.toHaveBeenCalled();
    });

    it('throws an error if no access token is found in memory', async () => {
      await expect(async () => {
        const client = new AuthorizationCode(clientConfig, clientSecret);
        await client.getToken(sessionManager);
      }).rejects.toThrow('No authentication credential found');
    });

    it('throws an error if no refresh token is found in memory', async () => {
      const mockAccessToken = await mocks.getMockAccessToken(
        clientConfig.authDomain,
        true
      );
      await sessionManager.setSessionItem('access_token', mockAccessToken.token);
      await expect(async () => {
        const client = new AuthorizationCode(clientConfig, clientSecret);
        await client.getToken(sessionManager);
      }).rejects.toThrow('Cannot persist session no valid refresh token found');
    });

    it('getToken refresh invalid_grant does not destroy session', async () => {
      const destroySpy = vi.spyOn(sessionManager, 'destroySession');
      mocks.fetchClient.mockResolvedValue({
        json: () => ({
          error: 'invalid_grant',
          error_description: 'Refresh token is invalid or expired',
        }),
      });

      const expiredAccessToken = await mocks.getMockAccessToken(
        clientConfig.authDomain,
        true
      );
      await sessionManager.setSessionItem('access_token', expiredAccessToken.token);
      await sessionManager.setSessionItem('refresh_token', 'refresh_token');

      const client = new AuthorizationCode(clientConfig, clientSecret);
      try {
        await expect(client.getToken(sessionManager)).rejects.toMatchObject({
          errorCode: KindeSDKErrorCode.STALE_REFRESH_TOKEN,
          message: 'Refresh token is invalid or expired',
        });
        expect(mocks.fetchClient).toHaveBeenCalled();
        expect(destroySpy).not.toHaveBeenCalled();
        expect(await sessionManager.getSessionItem('refresh_token')).toBe(
          'refresh_token'
        );
      } finally {
        destroySpy.mockRestore();
      }
    });

    it('isAuthenticated false after refresh invalid_grant without destroying session', async () => {
      const destroySpy = vi.spyOn(sessionManager, 'destroySession');
      const consoleErrorSpy = vi
        .spyOn(console, 'error')
        .mockImplementation(() => undefined);
      mocks.fetchClient.mockResolvedValue({
        json: () => ({
          error: 'invalid_grant',
          error_description: 'Refresh token is invalid or expired',
        }),
      });

      const expiredAccessToken = await mocks.getMockAccessToken(
        clientConfig.authDomain,
        true
      );
      await sessionManager.setSessionItem('access_token', expiredAccessToken.token);
      await sessionManager.setSessionItem('refresh_token', 'refresh_token');

      const client = new AuthorizationCode(clientConfig, clientSecret);
      try {
        await expect(client.isAuthenticated(sessionManager)).resolves.toBe(false);
        expect(destroySpy).not.toHaveBeenCalled();
        expect(await sessionManager.getSessionItem('refresh_token')).toBe(
          'refresh_token'
        );
      } finally {
        destroySpy.mockRestore();
        consoleErrorSpy.mockRestore();
      }
    });

    it('fetches new tokens if access token is expired and refresh token is available', async () => {
      const newAccessToken = await mocks.getMockAccessToken(clientConfig.authDomain);
      const newIdToken = await mocks.getMockIdToken(clientConfig.authDomain);
      mocks.fetchClient.mockResolvedValue({
        json: () => ({
          access_token: newAccessToken.token,
          refresh_token: 'new_refresh_token',
          id_token: newIdToken.token,
        }),
      });

      const expiredAccessToken = await mocks.getMockAccessToken(
        clientConfig.authDomain,
        true
      );
      await sessionManager.setSessionItem('access_token', expiredAccessToken.token);
      await sessionManager.setSessionItem('refresh_token', 'refresh_token');

      const body = new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: clientConfig.clientId,
        client_secret: clientSecret,
        refresh_token: 'refresh_token',
      });

      const headers = new Headers();
      headers.append(...getSDKHeader());
      headers.append(
        'Content-Type',
        'application/x-www-form-urlencoded; charset=UTF-8'
      );

      const client = new AuthorizationCode(clientConfig, clientSecret);
      await client.getToken(sessionManager);
      expect(mocks.fetchClient).toHaveBeenCalledWith(
        `${clientConfig.authDomain}/oauth2/token`,
        { method: 'POST', headers, body, credentials: undefined }
      );
    });

    it('overrides SDK version header if options are provided to client constructor', async () => {
      const newAccessToken = await mocks.getMockAccessToken(clientConfig.authDomain);
      const newIdToken = await mocks.getMockIdToken(clientConfig.authDomain);
      mocks.fetchClient.mockResolvedValue({
        json: () => ({
          access_token: newAccessToken.token,
          refresh_token: 'new_refresh_token',
          id_token: newIdToken.token,
        }),
      });

      const expiredAccessToken = await mocks.getMockAccessToken(
        clientConfig.authDomain,
        true
      );
      await sessionManager.setSessionItem('access_token', expiredAccessToken.token);
      await sessionManager.setSessionItem('refresh_token', 'refresh_token');

      const headerOverrides: SDKHeaderOverrideOptions = {
        framework: 'TypeScript-Framework',
        frameworkVersion: '1.1.1',
      };

      const headers = new Headers();
      headers.append(...getSDKHeader(headerOverrides));
      headers.append(
        'Content-Type',
        'application/x-www-form-urlencoded; charset=UTF-8'
      );

      const client = new AuthorizationCode(
        {
          ...clientConfig,
          ...headerOverrides,
        },
        clientSecret
      );
      await client.getToken(sessionManager);
      expect(mocks.fetchClient).toHaveBeenCalledWith(
        `${clientConfig.authDomain}/oauth2/token`,
        expect.objectContaining({ headers })
      );
    });

    it('commits new tokens to memory if new tokens are fetched', async () => {
      const newAccessToken = await mocks.getMockAccessToken(clientConfig.authDomain);
      const newIdToken = await mocks.getMockIdToken(clientConfig.authDomain);
      const newRefreshToken = 'new_refresh_token';

      mocks.fetchClient.mockResolvedValue({
        json: () => ({
          access_token: newAccessToken.token,
          refresh_token: newRefreshToken,
          id_token: newIdToken.token,
        }),
      });

      const expiredAccessToken = await mocks.getMockAccessToken(
        clientConfig.authDomain,
        true
      );
      await sessionManager.setSessionItem('access_token', expiredAccessToken.token);
      await sessionManager.setSessionItem('refresh_token', 'refresh_token');

      const client = new AuthorizationCode(clientConfig, clientSecret);
      await client.getToken(sessionManager);
      expect(mocks.fetchClient).toHaveBeenCalledTimes(1);

      const foundRefreshToken = await sessionManager.getSessionItem('refresh_token');
      const foundAccessToken = await sessionManager.getSessionItem('access_token');
      const foundIdToken = await sessionManager.getSessionItem('id_token');

      expect(foundAccessToken).toBe(newAccessToken.token);
      expect(foundRefreshToken).toBe(newRefreshToken);
      expect(foundIdToken).toBe(newIdToken.token);
    });

    it('throws error if refreshTokens abstract method fails to refresh existing tokens', async () => {
      mocks.fetchClient.mockRejectedValue(Error('failed-refresh-attempt'));
      await sessionManager.setSessionItem('refresh_token', 'mines are here');
      await sessionManager.setSessionItem(
        'access_token',
        (await mocks.getMockAccessToken(clientConfig.authDomain, true)).token
      );

      const client = new AuthorizationCode(clientConfig, clientSecret);
      const getTokenFn = async () => await client.getToken(sessionManager);
      await expect(getTokenFn).rejects.toBeInstanceOf(KindeSDKError);
      await expect(getTokenFn).rejects.toHaveProperty(
        'errorCode',
        KindeSDKErrorCode.FAILED_TOKENS_REFRESH_ATTEMPT
      );
    });
  });

  describe('refreshTokens()', () => {
    afterEach(async () => {
      mocks.fetchClient.mockClear();
      await sessionManager.destroySession();
    });

    it('throws on refresh invalid_grant without destroying session', async () => {
      const destroySpy = vi.spyOn(sessionManager, 'destroySession');
      mocks.fetchClient.mockResolvedValue({
        json: () => ({
          error: 'invalid_grant',
        }),
      });
      await sessionManager.setSessionItem('refresh_token', 'refresh_token');
      await sessionManager.setSessionItem('access_token', 'access_token');

      const client = new AuthorizationCode(clientConfig, clientSecret);
      try {
        await expect(client.refreshTokens(sessionManager)).rejects.toMatchObject({
          name: 'KindeSDKError',
          errorCode: KindeSDKErrorCode.STALE_REFRESH_TOKEN,
          message: 'invalid_grant',
        });
        expect(destroySpy).not.toHaveBeenCalled();
        expect(await sessionManager.getSessionItem('access_token')).toBe(
          'access_token'
        );
        expect(await sessionManager.getSessionItem('refresh_token')).toBe(
          'refresh_token'
        );
      } finally {
        destroySpy.mockRestore();
      }
    });

    it('throws on refresh invalid_grant with error_description without destroying session', async () => {
      const destroySpy = vi.spyOn(sessionManager, 'destroySession');
      mocks.fetchClient.mockResolvedValue({
        json: () => ({
          error: 'invalid_grant',
          error_description: 'Refresh token is invalid or expired',
        }),
      });
      await sessionManager.setSessionItem('refresh_token', 'refresh_token');
      await sessionManager.setSessionItem('access_token', 'access_token');

      const client = new AuthorizationCode(clientConfig, clientSecret);
      try {
        await expect(client.refreshTokens(sessionManager)).rejects.toMatchObject({
          errorCode: KindeSDKErrorCode.STALE_REFRESH_TOKEN,
          message: 'Refresh token is invalid or expired',
        });
        expect(destroySpy).not.toHaveBeenCalled();
        expect(await sessionManager.getSessionItem('refresh_token')).toBe(
          'refresh_token'
        );
      } finally {
        destroySpy.mockRestore();
      }
    });

    it('destroys session on non-invalid_grant refresh error', async () => {
      const destroySpy = vi.spyOn(sessionManager, 'destroySession');
      mocks.fetchClient.mockResolvedValue({
        json: () => ({
          error: 'invalid_client',
          error_description: 'Client authentication failed',
        }),
      });
      await sessionManager.setSessionItem('refresh_token', 'refresh_token');
      await sessionManager.setSessionItem('access_token', 'access_token');

      const client = new AuthorizationCode(clientConfig, clientSecret);
      try {
        await expect(client.refreshTokens(sessionManager)).rejects.toThrow(
          'Client authentication failed'
        );
        expect(destroySpy).toHaveBeenCalled();
        // destroySession is awaited before throw — session already cleared
        expect(await sessionManager.getSessionItem('access_token')).toBeNull();
        expect(await sessionManager.getSessionItem('refresh_token')).toBeNull();
      } finally {
        destroySpy.mockRestore();
      }
    });

    it('commits tokens on successful refresh', async () => {
      const newAccessToken = await mocks.getMockAccessToken(clientConfig.authDomain);
      const newIdToken = await mocks.getMockIdToken(clientConfig.authDomain);
      const destroySpy = vi.spyOn(sessionManager, 'destroySession');
      mocks.fetchClient.mockResolvedValue({
        json: () => ({
          access_token: newAccessToken.token,
          refresh_token: 'new_refresh_token',
          id_token: newIdToken.token,
        }),
      });
      await sessionManager.setSessionItem('refresh_token', 'refresh_token');
      await sessionManager.setSessionItem('access_token', 'access_token');

      const client = new AuthorizationCode(clientConfig, clientSecret);
      try {
        const tokens = await client.refreshTokens(sessionManager);
        expect(tokens.access_token).toBe(newAccessToken.token);
        expect(destroySpy).not.toHaveBeenCalled();
        expect(await sessionManager.getSessionItem('access_token')).toBe(
          newAccessToken.token
        );
        expect(await sessionManager.getSessionItem('refresh_token')).toBe(
          'new_refresh_token'
        );
        expect(await sessionManager.getSessionItem('id_token')).toBe(
          newIdToken.token
        );
      } finally {
        destroySpy.mockRestore();
      }
    });

    it('invalid_grant with commitToSession false does not destroy session', async () => {
      const destroySpy = vi.spyOn(sessionManager, 'destroySession');
      mocks.fetchClient.mockResolvedValue({
        json: () => ({
          error: 'invalid_grant',
          error_description: 'Refresh token is invalid or expired',
        }),
      });
      await sessionManager.setSessionItem('refresh_token', 'refresh_token');
      await sessionManager.setSessionItem('access_token', 'access_token');

      const client = new AuthorizationCode(clientConfig, clientSecret);
      try {
        await expect(
          client.refreshTokens(sessionManager, false)
        ).rejects.toMatchObject({
          errorCode: KindeSDKErrorCode.STALE_REFRESH_TOKEN,
        });
        expect(destroySpy).not.toHaveBeenCalled();
        expect(await sessionManager.getSessionItem('access_token')).toBe(
          'access_token'
        );
      } finally {
        destroySpy.mockRestore();
      }
    });

    it('sequential refresh invalid_grant never destroys session', async () => {
      const destroySpy = vi.spyOn(sessionManager, 'destroySession');
      mocks.fetchClient.mockResolvedValue({
        json: () => ({
          error: 'invalid_grant',
          error_description: 'Refresh token is invalid or expired',
        }),
      });
      await sessionManager.setSessionItem('refresh_token', 'refresh_token');
      await sessionManager.setSessionItem('access_token', 'access_token');

      const client = new AuthorizationCode(clientConfig, clientSecret);
      try {
        await expect(client.refreshTokens(sessionManager)).rejects.toMatchObject({
          errorCode: KindeSDKErrorCode.STALE_REFRESH_TOKEN,
        });
        await expect(client.refreshTokens(sessionManager)).rejects.toMatchObject({
          errorCode: KindeSDKErrorCode.STALE_REFRESH_TOKEN,
        });
        expect(destroySpy).not.toHaveBeenCalled();
        expect(await sessionManager.getSessionItem('refresh_token')).toBe(
          'refresh_token'
        );
      } finally {
        destroySpy.mockRestore();
      }
    });
  });

  describe('getUserProfile()', () => {
    afterEach(async () => {
      mocks.fetchClient.mockClear();
      await sessionManager.destroySession();
    });

    it('fetches user profile using the available access token', async () => {
      const mockAccessToken = await mocks.getMockAccessToken(
        clientConfig.authDomain
      );
      await sessionManager.setSessionItem('access_token', mockAccessToken.token);

      const headers = new Headers();
      headers.append('Authorization', `Bearer ${mockAccessToken.token}`);
      headers.append('Accept', 'application/json');

      mocks.fetchClient.mockResolvedValue({
        json: () => ({
          family_name: 'family_name',
          given_name: 'give_name',
          email: 'test@test.com',
          picture: null,
          id: 'id',
        }),
      });

      const client = new AuthorizationCode(clientConfig, clientSecret);
      await client.getUserProfile(sessionManager);
      expect(mocks.fetchClient).toHaveBeenCalledWith(
        `${clientConfig.authDomain}/oauth2/v2/user_profile`,
        { method: 'GET', headers }
      );
    });
  });
});
