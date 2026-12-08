import { client as usersClient } from "@/api/users/client.gen";
import { client as chatClient } from "@/api/chat/client.gen";
import { client as mediaClient } from "@/api/media/client.gen";
import { client as matchesClient } from "@/api/matches/client.gen";
import { client as notificationsClient } from "@/api/notifications/client.gen";

export type TokenRefresher = (
  forceRefresh?: boolean,
) => Promise<string | undefined>;

let token: string | undefined = undefined;
let tokenRefresher: TokenRefresher | undefined = undefined;

const baseURL: string | undefined = import.meta.env.VITE_REST_API_BASE_URL;

const apiClients = [
  { client: usersClient, path: "/user" },
  { client: chatClient, path: "/chat" },
  { client: mediaClient, path: "/media" },
  { client: matchesClient, path: "/matches" },
  { client: notificationsClient, path: "/notifications" },
] as const;

const setAuthorizationHeader = (
  headers:
    | ({ set?: (name: string, value: string) => void } & Record<
        string,
        unknown
      >)
    | undefined,
  authToken: string,
) => {
  if (!headers) return;
  if (typeof headers.set === "function") {
    headers.set("Authorization", `Bearer ${authToken}`);
  } else {
    headers.Authorization = `Bearer ${authToken}`;
  }
};

// Set the correct baseURL on each client using hey-api's setConfig().
// NOTE: interceptors cannot override baseURL — hey-api calls buildUrl() before axios
// runs and passes `baseURL: ''` to axios, making interceptor overrides ineffective.
apiClients.forEach(({ client, path }) => {
  if (baseURL) {
    client.setConfig({ baseURL: baseURL + path });
  }

  // Ensure the access token is fresh before sending any request.
  client.instance.interceptors.request.use(async (config) => {
    if (tokenRefresher) {
      const validToken = await tokenRefresher(false);
      token = validToken;
    }
    if (token) {
      setAuthorizationHeader(config.headers, token);
    }
    return config;
  });

  // If a request still gets a 401 (e.g. token expired in-flight or clock skew),
  // force-refresh the token once and retry the request.
  client.instance.interceptors.response.use(
    (response) => response,
    async (error) => {
      const originalRequest = error?.config as
        (typeof error.config & { _retry?: boolean }) | undefined;

      if (
        error?.response?.status === 401 &&
        originalRequest &&
        !originalRequest._retry &&
        tokenRefresher
      ) {
        originalRequest._retry = true;
        try {
          const freshToken = await tokenRefresher(true);
          if (freshToken) {
            token = freshToken;
            setAuthorizationHeader(originalRequest.headers, freshToken);
            return client.instance.request(originalRequest);
          }
        } catch {
          return Promise.reject(error);
        }
      }

      return Promise.reject(error);
    },
  );
});

export const setToken = (newToken?: string) => {
  token = newToken;
};

export const setTokenRefresher = (refresher?: TokenRefresher) => {
  tokenRefresher = refresher;
};
