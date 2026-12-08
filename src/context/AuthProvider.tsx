import React, { useState, useEffect, useMemo, useRef } from "react";
import Keycloak from "keycloak-js";
// import { keycloak } from "../plugins/keycloak";
import { AuthContext, type AuthContextType } from "./AuthContext";
import Loader from "@/components/ui/Loader";
import { setToken, setTokenRefresher } from "@/plugins/clients";
import { getCoordinates } from "@/utils/geolocation";
import { useDiscoverStore } from "@/store/useDiscoverStore";
import { checkAndUpdateLocationIfNeeded } from "@/utils/locationUpdate";
import { Users } from "@/api/users";

// Create Keycloak instance directly here to avoid import issues
const keycloak = new Keycloak({
  url: import.meta.env.VITE_KEYCLOAK_URL,
  realm: import.meta.env.VITE_KEYCLOAK_REALM,
  clientId: import.meta.env.VITE_KEYCLOAK_CLIENT_ID,
});

const TOKEN_REFRESH_MIN_VALIDITY_SEC = 30;
const PROACTIVE_REFRESH_MAX_LEAD_MS = 45_000;
const MIN_REFRESH_DELAY_MS = 5_000;

let keycloakInitPromise: Promise<boolean> | undefined;

const initializeKeycloak = () => {
  if (!keycloakInitPromise) {
    keycloakInitPromise = keycloak
      .init({
        onLoad: "check-sso",
        pkceMethod: "S256",
        checkLoginIframe: false,
        silentCheckSsoRedirectUri: `${window.location.origin}/silent-check-sso.html`,
        redirectUri: window.location.origin + "/",
      })
      .catch((error) => {
        keycloakInitPromise = undefined;
        throw error;
      });
  }

  return keycloakInitPromise;
};

export const AuthProvider = ({ children }: { children: React.ReactNode }) => {
  const [authenticated, setAuthenticated] = useState(false);
  const [loading, setLoading] = useState(true);
  const [token, setTokenState] = useState<string | undefined>(undefined);
  const [userInfo, setUserInfo] = useState<Record<string, unknown> | null>(
    null,
  );
  const { setCoordinates } = useDiscoverStore();
  const heartbeatIntervalRef = useRef<ReturnType<typeof setInterval> | null>(
    null,
  );
  const refreshTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const syncToken = (newToken?: string) => {
    setToken(newToken);
    setTokenState(newToken);
  };

  const clearScheduledRefresh = () => {
    if (refreshTimeoutRef.current) {
      clearTimeout(refreshTimeoutRef.current);
      refreshTimeoutRef.current = null;
    }
  };

  const startHeartbeat = () => {
    if (heartbeatIntervalRef.current) {
      clearInterval(heartbeatIntervalRef.current);
    }
    // Call immediately on start
    Users.heartbeatCurrentUser().catch(console.error);
    // Then every 5 minutes
    heartbeatIntervalRef.current = setInterval(
      () => {
        Users.heartbeatCurrentUser().catch(console.error);
      },
      5 * 60 * 1000,
    );
  };

  const stopHeartbeat = () => {
    if (heartbeatIntervalRef.current) {
      clearInterval(heartbeatIntervalRef.current);
      heartbeatIntervalRef.current = null;
    }
  };

  useEffect(() => {
    const scheduleProactiveRefresh = () => {
      clearScheduledRefresh();

      if (!keycloak.authenticated || !keycloak.tokenParsed?.exp) {
        return;
      }

      const timeSkewSec = keycloak.timeSkew ?? 0;
      const expiresInMs =
        (keycloak.tokenParsed.exp + timeSkewSec) * 1000 - Date.now();

      if (expiresInMs <= MIN_REFRESH_DELAY_MS) {
        void refreshAccessToken(false);
        return;
      }

      const leadTimeMs = Math.min(
        PROACTIVE_REFRESH_MAX_LEAD_MS,
        Math.floor(expiresInMs * 0.25),
      );
      const delayMs = Math.max(expiresInMs - leadTimeMs, MIN_REFRESH_DELAY_MS);
      const minValiditySec = Math.ceil(leadTimeMs / 1000) + 10;

      refreshTimeoutRef.current = setTimeout(() => {
        void refreshAccessToken(false, minValiditySec);
      }, delayMs);
    };

    const refreshAccessToken = async (
      forceRefresh = false,
      minValiditySec = TOKEN_REFRESH_MIN_VALIDITY_SEC,
    ): Promise<string | undefined> => {
      if (!keycloak.authenticated || !keycloak.refreshToken) {
        syncToken(undefined);
        return undefined;
      }

      try {
        const minValidity = forceRefresh ? -1 : minValiditySec;
        const refreshed = await keycloak.updateToken(minValidity);
        if (refreshed) {
          syncToken(keycloak.token);
          scheduleProactiveRefresh();
        }
        return keycloak.token;
      } catch (error) {
        console.warn("Failed to refresh Keycloak token:", error);
        if (!keycloak.authenticated) {
          syncToken(undefined);
          return undefined;
        }
        if (!keycloak.isTokenExpired(0)) {
          return keycloak.token;
        }
        return undefined;
      }
    };

    setTokenRefresher((forceRefresh = false) =>
      refreshAccessToken(forceRefresh),
    );

    keycloak.onAuthSuccess = async () => {
      setAuthenticated(true);
      syncToken(keycloak.token);
      scheduleProactiveRefresh();

      // Get and store user coordinates on login
      try {
        const coords = await getCoordinates();
        if (coords) {
          setCoordinates(coords.latitude, coords.longitude);
        }
      } catch (error) {
        console.warn("Failed to get user coordinates on login:", error);
      }

      // Check if location needs updating (7+ days old) and update if necessary
      try {
        const userId = keycloak.tokenParsed?.sub;
        if (userId) {
          await checkAndUpdateLocationIfNeeded(userId);
        }
      } catch (error) {
        console.warn("Failed to check/update location:", error);
      }

      // Start heartbeat to keep user online
      startHeartbeat();

      keycloak
        .loadUserInfo()
        .then((info) => setUserInfo(info as Record<string, unknown>));
    };

    keycloak.onAuthRefreshSuccess = () => {
      syncToken(keycloak.token);
      scheduleProactiveRefresh();
    };

    keycloak.onTokenExpired = () => {
      void refreshAccessToken(false);
    };

    keycloak.onAuthLogout = () => {
      setAuthenticated(false);
      setUserInfo(null);
      syncToken(undefined);
      clearScheduledRefresh();
      stopHeartbeat();
    };

    const handleVisibilityOrFocus = () => {
      if (document.visibilityState === "visible" && keycloak.authenticated) {
        void refreshAccessToken(false).then((freshToken) => {
          if (freshToken) {
            scheduleProactiveRefresh();
          }
        });
      }
    };

    document.addEventListener("visibilitychange", handleVisibilityOrFocus);
    window.addEventListener("focus", handleVisibilityOrFocus);

    initializeKeycloak()
      .then((auth) => {
        setAuthenticated(auth);
        syncToken(auth ? keycloak.token : undefined);
        if (auth) {
          scheduleProactiveRefresh();
        }
      })
      .catch((error) => {
        console.error("Keycloak initialization failed:", error);
      })
      .finally(() => setLoading(false));

    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityOrFocus);
      window.removeEventListener("focus", handleVisibilityOrFocus);
      setTokenRefresher(undefined);
      keycloak.onAuthSuccess = undefined;
      keycloak.onAuthRefreshSuccess = undefined;
      keycloak.onTokenExpired = undefined;
      keycloak.onAuthLogout = undefined;
      clearScheduledRefresh();
      stopHeartbeat();
    };
  }, []);

  const login = async (options?: { redirectUri?: string }) => {
    try {
      await initializeKeycloak();
      await keycloak.login({
        redirectUri: window.location.origin + "/",
        ...options,
      });
    } catch (error) {
      console.error("Keycloak login failed:", error);
    }
  };

  const logout = (options?: { redirectUri?: string }) =>
    keycloak.logout({ redirectUri: window.location.origin + "/", ...options });

  const contextValue: AuthContextType = useMemo(
    () => ({
      keycloak,
      authenticated,
      loading,
      userInfo,
      login,
      logout,
      token,
      refreshToken: async () => {
        const refreshed = await keycloak.updateToken(70);
        syncToken(keycloak.token);
        return refreshed;
      },
    }),
    [authenticated, loading, userInfo, token],
  );

  if (loading) {
    return (
      <div className="flex min-h-screen  w-full items-center justify-center bg-background">
        <Loader size="md" />
      </div>
    );
  }

  return (
    <AuthContext.Provider value={contextValue}>{children}</AuthContext.Provider>
  );
};
