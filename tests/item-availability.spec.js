const { test: base, expect } = require("@playwright/test");
const { randomUUID } = require("node:crypto");
const argon2 = require("argon2");
const db = require("../database");
const { encryptDetail } = require("../claim-crypto");

const home = "http://127.0.0.1:3000";

// Each test owns its accounts and items; existing demonstration data is preserved.
const test = base.extend({
    scenario: async ({}, use) => {
        const suffix = randomUUID();
        const password = randomUUID();
        const hash = await argon2.hash(password);
        const users = {};
        const itemIds = [];

        try {
            for (const role of ["student", "moderator", "otherStudent"]) {
                const username = role + "-" + suffix;
                const saved = db.prepare(`
                    INSERT INTO users (username, password_hash, role) VALUES (?, ?, ?)
                `).run(username, hash, role === "moderator" ? "moderator" : "student");
                users[role] = { id: Number(saved.lastInsertRowid), username };
            }

            for (const name of ["Claimed notebook ", "Available bottle "]) {
                const saved = db.prepare("INSERT INTO items (name, location) VALUES (?, ?)")
                    .run(name + suffix, "Claim test room " + suffix);
                itemIds.push(Number(saved.lastInsertRowid));
            }

            await use({
                users, password,
                itemId: itemIds[0],
                availableItemId: itemIds[1],
                name: "Claimed notebook " + suffix,
                location: "Claim test room " + suffix
            });
        } finally {
            for (const id of itemIds) {
                db.prepare("DELETE FROM claims WHERE item_id = ?").run(id);
                db.prepare("DELETE FROM items WHERE id = ?").run(id);
            }
            for (const user of Object.values(users)) {
                db.prepare("DELETE FROM users WHERE id = ?").run(user.id);
            }
        }
    }
});

async function signInAs(page, scenario, role) {
    await page.goto(home + "/login");
    await page.getByLabel("Username").fill(scenario.users[role].username);
    await page.getByLabel("Password").fill(scenario.password);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page).toHaveURL(home + (role === "moderator" ? "/moderator/claims" : "/items/new"));
}

test("approval removes an item from the home page and both kinds of search", async function ({ page, browser, scenario }) {
    await signInAs(page, scenario, "student");
    await page.goto(home + "/items/" + scenario.itemId + "/claim");
    await page.getByLabel("How can you identify this item?").fill("My initials are inside the cover.");
    await page.getByRole("button", { name: "Submit claim" }).click();
    await expect(page.getByText("Claim submitted. It is pending moderator review.")).toBeVisible();

    // A pending claim must leave the item visible until a moderator approves it.
    await page.goto(home + "/");
    await expect(page.locator("#item-list li").filter({ hasText: scenario.name })).toBeVisible();

    const moderator = await browser.newPage();
    try {
        await signInAs(moderator, scenario, "moderator");
        const claim = moderator.locator("#claims section").filter({ hasText: scenario.name });
        await expect(claim.locator("p")).toHaveText("My initials are inside the cover.");
        await claim.getByRole("button", { name: "Approve", exact: true }).click();
        await expect(moderator.locator("#claims section").filter({ hasText: scenario.name })).toHaveCount(0);

        await moderator.getByRole("link", { name: "Back to found items" }).click();
        await expect(moderator.locator("#item-list a").filter({ hasText: "Claim this item" }).first()).toBeVisible();
        await expect(moderator.locator("#item-list li").filter({ hasText: scenario.name })).toHaveCount(0);

        for (const search of ["", scenario.name, scenario.location]) {
            const response = await page.request.get(home + "/api/items", { params: { search } });
            expect(response.status()).toBe(200);
            const ids = (await response.json()).map(item => item.id);
            expect(ids).not.toContain(scenario.itemId);
            if (search !== scenario.name) {
                expect(ids).toContain(scenario.availableItemId);
            }
        }

        // Approval preserves the item and its ownership history.
        expect(db.prepare("SELECT id FROM items WHERE id = ?").get(scenario.itemId)).toBeTruthy();
        expect(db.prepare("SELECT status FROM claims WHERE item_id = ?").get(scenario.itemId).status).toBe("approved");
    } finally {
        await moderator.close();
    }
});

test("approval blocks old claim links and forms opened before the decision", async function ({ page, scenario }) {
    await signInAs(page, scenario, "otherStudent");
    const claimUrl = home + "/items/" + scenario.itemId + "/claim";
    await page.goto(claimUrl);
    const csrfToken = await page.locator('input[name="csrfToken"]').inputValue();

    // Another student's claim is approved while this form is still open.
    db.prepare(`
        INSERT INTO claims (item_id, user_id, identifying_detail, status)
        VALUES (?, ?, ?, 'approved')
    `).run(scenario.itemId, scenario.users.student.id, encryptDetail("My initials are inside the cover."));

    const submission = await page.request.post(claimUrl, {
        form: { csrfToken, detail: "A different student's detail" },
        maxRedirects: 0
    });
    expect(submission.status()).toBe(409);
    expect(await submission.text()).toBe("This item has already been claimed.");

    const form = await page.request.get(claimUrl);
    expect(form.status()).toBe(409);
    expect(await form.text()).toBe("This item has already been claimed.");
    expect(db.prepare("SELECT COUNT(*) AS count FROM claims WHERE item_id = ?").get(scenario.itemId).count).toBe(1);

    // An already-approved item is also excluded without another review action.
    const response = await page.request.get(home + "/api/items", { params: { search: scenario.name } });
    expect(await response.json()).toEqual([]);
});

test("rejecting a claim keeps the item listed and available for another student", async function ({ page, scenario }) {
    db.prepare(`
        INSERT INTO claims (item_id, user_id, identifying_detail) VALUES (?, ?, ?)
    `).run(scenario.itemId, scenario.users.student.id, encryptDetail("A detail that does not match."));

    await signInAs(page, scenario, "moderator");
    const claim = page.locator("#claims section").filter({ hasText: scenario.name });
    await claim.getByRole("button", { name: "Reject", exact: true }).click();
    await expect(page.locator("#claims section").filter({ hasText: scenario.name })).toHaveCount(0);
    await page.getByRole("link", { name: "Back to found items" }).click();
    await expect(page.locator("#item-list li").filter({ hasText: scenario.name })).toBeVisible();

    await signInAs(page, scenario, "otherStudent");
    await page.goto(home + "/items/" + scenario.itemId + "/claim");
    await page.getByLabel("How can you identify this item?").fill("The correct identifying detail.");
    await page.getByRole("button", { name: "Submit claim" }).click();
    await expect(page.getByText("Claim submitted. It is pending moderator review.")).toBeVisible();
});
