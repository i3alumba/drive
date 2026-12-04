import { expect, test } from "@playwright/test";

for (const proactive of [false, true]) {
  test(`refreshes ${proactive ? "expiring" : "rejected"} credentials without navigation`, async ({
    page,
    context,
    baseURL,
  }) => {
    const old = proactive
      ? `e30.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 10 })).toString("base64url")}.signature`
      : "old-access";
    await context.addCookies([
      { name: "access_token", value: old, url: baseURL! },
      { name: "refresh_token", value: "old-refresh", url: baseURL! },
    ]);
    let refreshes = 0;
    await context.route("**/api/**", async (route) => {
      const req = route.request();
      const path = new URL(req.url()).pathname;
      if (path === "/api/token/refresh/") {
        expect(req.postDataJSON()).toEqual({ refresh: "old-refresh" });
        refreshes++;
        await new Promise((resolve) => setTimeout(resolve, 100));
        return route.fulfill({
          json: { access: "new-access", refresh: "new-refresh" },
        });
      }
      if (req.headers().authorization !== "Bearer new-access")
        return route.fulfill({ status: 401, json: {} });
      if (path === "/api/spaces")
        return route.fulfill({
          json: [{ id: "personal", name: "My files", permission: "edit" }],
        });
      if (path === "/api/files")
        return route.fulfill({
          json: [
            { name: "movie.mp4", path: "movie.mp4", size: 12, isDir: false },
          ],
        });
      return route.fulfill({ json: [] });
    });
    await page.goto("/");
    await expect(
      page.getByRole("button", { name: /^movie\.mp4/ }),
    ).toBeVisible();
    expect(refreshes).toBe(1);
    expect(new URL(page.url()).origin).toBe(baseURL);
    expect(
      (await context.cookies()).find((c) => c.name === "refresh_token")?.value,
    ).toBe("new-refresh");
  });
}

for (const refreshFailure of [false, true]) {
  test(`temporary ${refreshFailure ? "refresh" : "Drive"} failure keeps the page and recovers`, async ({
    page,
    context,
    baseURL,
  }) => {
    await context.addCookies([
      { name: "access_token", value: "old-access", url: baseURL! },
      { name: "refresh_token", value: "refresh", url: baseURL! },
    ]);
    let unavailable = true;
    await context.route("**/api/**", (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/api/token/refresh/")
        return route.fulfill({
          status: unavailable ? 503 : 200,
          json: { access: "new-access" },
        });
      if (unavailable)
        return route.fulfill({ status: refreshFailure ? 401 : 503, json: {} });
      if (path === "/api/spaces")
        return route.fulfill({
          json: [{ id: "personal", name: "My files", permission: "edit" }],
        });
      return route.fulfill({ json: [] });
    });
    await page.goto("/");
    await expect(page.getByRole("alert")).toContainText(
      "temporarily unavailable",
    );
    expect(new URL(page.url()).origin).toBe(baseURL);
    unavailable = false;
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(
      page.getByRole("button", { name: "Create", exact: true }),
    ).toBeEnabled();
  });
}
