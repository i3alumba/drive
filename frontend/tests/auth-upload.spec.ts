import { expect, test } from "@playwright/test";

test("XHR upload refreshes once and retries with the same form data", async ({
  page,
  context,
  baseURL,
}) => {
  await context.addCookies([
    { name: "access_token", value: "old-access", url: baseURL! },
    { name: "refresh_token", value: "refresh", url: baseURL! },
  ]);
  let uploads = 0;
  let refreshes = 0;
  await context.route("**/api/**", (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === "/api/token/refresh/") {
      refreshes++;
      return route.fulfill({
        json: { access: "new-access", refresh: "new-refresh" },
      });
    }
    if (path === "/api/torrents" && request.method() === "POST") {
      uploads++;
      expect(request.postData()).toContain("fixture-content");
      return route.fulfill({
        status:
          request.headers().authorization === "Bearer new-access" ? 200 : 401,
        json: {},
      });
    }
    if (path === "/api/spaces")
      return route.fulfill({
        json: [{ id: "personal", name: "My files", permission: "edit" }],
      });
    return route.fulfill({ json: [] });
  });
  await page.goto("/");
  await expect(
    page.getByRole("button", { name: "Create", exact: true }),
  ).toBeEnabled();
  await page
    .getByText("Upload file", { exact: true })
    .locator("input")
    .setInputFiles({
      name: "fixture.torrent",
      mimeType: "application/x-bittorrent",
      buffer: Buffer.from("fixture-content"),
    });
  await expect(page.getByRole("region", { name: "Transfers" })).toContainText(
    "Torrent added",
  );
  expect(uploads).toBe(2);
  expect(refreshes).toBe(1);
  expect(new URL(page.url()).origin).toBe(baseURL);
});

for (const rejectedRefresh of [false, true]) {
  test(`login follows ${rejectedRefresh ? "rejected refresh" : "repeated 401"}, without a retry loop`, async ({
    page,
    context,
    baseURL,
  }) => {
    await context.addCookies([
      { name: "access_token", value: "old-access", url: baseURL! },
      { name: "refresh_token", value: "refresh", url: baseURL! },
    ]);
    let refreshes = 0;
    await context.route("https://main.i3alumba.ru/login", (route) =>
      route.fulfill({ contentType: "text/html", body: "Login fixture" }),
    );
    await context.route("**/api/**", (route) => {
      if (new URL(route.request().url()).pathname === "/api/token/refresh/") {
        refreshes++;
        return route.fulfill({
          status: rejectedRefresh ? 401 : 200,
          json: { access: "new-access" },
        });
      }
      return route.fulfill({ status: 401, json: {} });
    });
    await page.goto("/").catch(() => {});
    await page.waitForURL("https://main.i3alumba.ru/login");
    expect(refreshes).toBe(1);
  });
}
