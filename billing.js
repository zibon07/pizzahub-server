import Stripe from "stripe";
import { ObjectId } from "mongodb";

const FREE_LIMIT = 3;
const SLOTS = ["pending", "approved"];
let deps;

const userFilter = (id) => ({ _id: { $in: [new ObjectId(id), id] } });
const findUser = (id) => (ObjectId.isValid(id) ? deps.users.findOne(userFilter(id)) : null);
const isPremium = (u) => u?.subscriptionPlan === "premium" && new Date(u.subscriptionExpiresAt) > new Date();
const slotsUsed = (vendorId) => deps.menuItems.countDocuments({ vendorId, status: { $in: SLOTS } });
const periodEnd = (sub) => new Date((sub.items.data[0].current_period_end ?? sub.current_period_end) * 1000);

const safe = (fn) => async (req, res, next) => {
    try {
        await fn(req, res, next);
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: "Something went wrong" });
    }
};

// used by BOTH checkout-verify and the webhook
async function activate(session) {
    const userId = session.metadata?.userId;
    if (!userId || session.status !== "complete" || session.payment_status !== "paid") return false;
    if (await deps.transactions.findOne({ stripeSessionId: session.id })) return true; // already used

    const sub = await deps.stripe.subscriptions.retrieve(session.subscription);
    if (sub.status !== "active") return false;

    await deps.users.updateOne(userFilter(userId), {
        $set: {
            subscriptionPlan: "premium",
            subscriptionExpiresAt: periodEnd(sub),
            stripeSubscriptionId: sub.id,
            cancelAtPeriodEnd: false,
        },
    });
    await deps.transactions.updateOne(
        { stripeSessionId: session.id },
        {
            $setOnInsert: {
                vendorId: userId,
                plan: "premium",
                amount: session.amount_total / 100,
                currency: session.currency,
                stripeSessionId: session.id,
                stripeSubscriptionId: sub.id,
                status: "paid",
                createdAt: new Date(),
            },
        },
        { upsert: true }
    );
    return true;
}

async function renewal(invoice, status) {
    if (invoice.billing_reason !== "subscription_cycle") return;
    const sub = await deps.stripe.subscriptions.retrieve(
        invoice.parent?.subscription_details?.subscription ?? invoice.subscription
    );
    const vendorId = sub.metadata?.vendorId;
    if (!vendorId) return;

    if (status === "paid") {
        await deps.users.updateOne(
            { ...userFilter(vendorId), stripeSubscriptionId: sub.id },
            { $set: { subscriptionPlan: "premium", subscriptionExpiresAt: periodEnd(sub) } }
        );
    }
    const record = {
        vendorId,
        plan: "premium",
        amount: (status === "paid" ? invoice.amount_paid : invoice.amount_due) / 100,
        currency: invoice.currency,
        stripeSubscriptionId: sub.id,
        status,
        createdAt: new Date(),
    };
    await deps.transactions.updateOne(
        { stripeInvoiceId: invoice.id },
        status === "paid" ? { $set: record } : { $setOnInsert: record },
        { upsert: true }
    );
}

async function downgrade(sub) {
    const vendorId = sub.metadata?.vendorId;
    if (!vendorId) return;
    const result = await deps.users.updateOne(
        { ...userFilter(vendorId), stripeSubscriptionId: sub.id },
        { $set: { subscriptionPlan: "free", subscriptionExpiresAt: null, cancelAtPeriodEnd: false } }
    );
    if (!result.matchedCount) return;

    const extra = await deps.menuItems.find({ vendorId, status: "approved" }).sort({ createdAt: -1 }).skip(FREE_LIMIT).toArray();
    if (extra.length) {
        await deps.menuItems.updateMany({ _id: { $in: extra.map((i) => i._id) } }, { $set: { status: "inactive" } });
    }
}

export async function stripeWebhook(req, res) {
    let event;
    try {
        event = deps.stripe.webhooks.constructEvent(req.body, req.headers["stripe-signature"], process.env.STRIPE_WEBHOOK_SECRET);
    } catch {
        return res.status(400).send("Invalid signature");
    }

    try {
        const object = event.data.object;
        if (event.type === "checkout.session.completed") await activate(object);
        if (event.type === "invoice.paid") await renewal(object, "paid");
        if (event.type === "invoice.payment_failed") await renewal(object, "failed");
        if (event.type === "customer.subscription.deleted") await downgrade(object);
        if (event.type === "customer.subscription.updated") {
            await deps.users.updateOne(
                { stripeSubscriptionId: object.id },
                { $set: { cancelAtPeriodEnd: object.cancel_at_period_end } }
            );
        }
        res.json({ received: true });
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: "Webhook failed" });
    }
}

export async function markPremium(items) {
    const list = await deps.users
        .find({ subscriptionPlan: "premium", subscriptionExpiresAt: { $gt: new Date() } }, { projection: { _id: 1 } })
        .toArray();
    const ids = new Set(list.map((u) => String(u._id)));
    return items.map((i) => ({ ...i, isPremium: ids.has(i.vendorId) }));
}

export function setupBilling(app, { menuItems, users, transactions, asVendor, asAdmin }) {
    deps = { menuItems, users, transactions, stripe: new Stripe(process.env.STRIPE_SECRET_KEY) };

    const requireSlot = async (req, res, next) => {
        if (!isPremium(await findUser(req.user.id)) && (await slotsUsed(req.user.id)) >= FREE_LIMIT) {
            return res.status(403).json({ message: "Free plan allows 3 active or pending items. Upgrade to Premium." });
        }
        next();
    };

    app.post("/menu-items", ...asVendor, safe(requireSlot));
    app.put("/menu-items/:id", ...asVendor, safe(async (req, res, next) => {
        if (!ObjectId.isValid(req.params.id)) return next();
        const item = await menuItems.findOne({ _id: new ObjectId(req.params.id), vendorId: req.user.id });
        return item && !SLOTS.includes(item.status) ? requireSlot(req, res, next) : next();
    }));
    app.patch("/menu-items/:id/availability", ...asVendor, safe(async (req, res, next) =>
        req.body?.active === true ? requireSlot(req, res, next) : next()
    ));
    app.patch("/menu-items/:id/status", ...asAdmin, safe(async (req, res, next) => {
        if (req.body?.status !== "approved" || !ObjectId.isValid(req.params.id)) return next();
        const item = await menuItems.findOne({ _id: new ObjectId(req.params.id) });
        if (item?.vendorId && !isPremium(await findUser(item.vendorId))) {
            const live = await menuItems.countDocuments({ vendorId: item.vendorId, status: "approved", _id: { $ne: item._id } });
            if (live >= FREE_LIMIT) return res.status(409).json({ message: "This free vendor already has 3 live items" });
        }
        next();
    }));

    app.post("/payments/checkout-verify", ...asVendor, safe(async (req, res) => {
        const { sessionId } = req.body ?? {};
        if (typeof sessionId !== "string" || !sessionId) {
            return res.status(400).json({ success: false, message: "Session ID is required" });
        }
        const session = await deps.stripe.checkout.sessions.retrieve(sessionId);
        if (session.metadata?.userId !== req.user.id) {
            return res.status(403).json({ success: false, message: "This payment isn't yours" });
        }
        const success = await activate(session);
        res.status(success ? 200 : 400).json({ success, message: success ? "Payment verified" : "Payment verification failed" });
    }));

    app.get("/vendor/subscription", ...asVendor, safe(async (req, res) => {
        const user = await findUser(req.user.id);
        const premium = isPremium(user);
        res.json({
            plan: premium ? "premium" : "free",
            expiresAt: premium ? user.subscriptionExpiresAt : null,
            cancelAtPeriodEnd: premium && Boolean(user.cancelAtPeriodEnd),
            used: await slotsUsed(req.user.id),
            limit: FREE_LIMIT,
        });
    }));

    app.post("/billing/cancel", ...asVendor, safe(async (req, res) => {
        const user = await findUser(req.user.id);
        if (!isPremium(user)) return res.status(409).json({ message: "No active subscription" });
        await deps.stripe.subscriptions.update(user.stripeSubscriptionId, { cancel_at_period_end: true });
        await users.updateOne(userFilter(req.user.id), { $set: { cancelAtPeriodEnd: true } });
        res.json({ message: "Your plan will end at the close of this billing period" });
    }));

    app.get("/admin/transactions", ...asAdmin, safe(async (req, res) => {
        const list = await transactions.find().sort({ createdAt: -1 }).limit(200).toArray();
        res.json(await Promise.all(list.map(async (t) => {
            const u = await findUser(t.vendorId);
            return { ...t, vendor: u ? { name: u.name, email: u.email } : null };
        })));
    }));

    app.get("/featured-items", safe(async (req, res) => {
        const list = await users
            .find({ subscriptionPlan: "premium", subscriptionExpiresAt: { $gt: new Date() } }, { projection: { _id: 1 } })
            .toArray();
        const ids = list.map((u) => String(u._id));
        const first = await menuItems.find({ status: "approved", vendorId: { $in: ids } }).limit(6).toArray();
        const rest = first.length < 6
            ? await menuItems.find({ status: "approved", vendorId: { $nin: ids } }).limit(6 - first.length).toArray()
            : [];
        res.json([...first.map((i) => ({ ...i, isPremium: true })), ...rest]);
    }));
}