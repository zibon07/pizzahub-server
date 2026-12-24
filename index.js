import "dotenv/config";
import express from "express";
import cors from "cors";
import { MongoClient, ObjectId } from "mongodb";
import { createAuth } from "./auth.js";
import { setupBilling, stripeWebhook, markPremium } from "./billing.js";

const app = express();
const PORT = process.env.PORT || 5000;

app.post("/stripe/webhook", express.raw({ type: "application/json" }), stripeWebhook);

app.use(express.json());
app.use(cors({ origin: process.env.AUTH_URL ?? "http://localhost:3000" })); // set CLIENT_URL when you deploy

const client = new MongoClient(
    `mongodb+srv://${process.env.DB_USERNAME}:${process.env.DB_PASSWORD}@cluster0.o8bkmbg.mongodb.net/`
);

try {
    await client.connect();
    console.log("You successfully connected to MongoDB!");
} catch (err) {
    console.error("MongoDB connection failed:", err.message);
    process.exit(1);
}

const db = client.db("pizzahub");
const menuItems = db.collection("menuItems");
const orders = db.collection("orders");
const users = db.collection("user"); // Better Auth's user collection
const transactions = db.collection("transactions"); // stays empty until the Stripe step

const { requireAuth, requireRole } = createAuth(users);
const asVendor = [requireAuth, requireRole("vendor")];
const asCustomer = [requireAuth, requireRole("customer")];
const asAdmin = [requireAuth, requireRole("admin")];

setupBilling(app, { menuItems, users, transactions, asVendor, asAdmin });

/* ---------- helpers ---------- */

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const isText = (v) => typeof v === "string" && v.trim().length > 0;

const ALLOWED_CATEGORIES = [
    "Classic Pizzas",
    "Vegetarian Pizzas",
    "Meat Lovers",
    "Specialty / Gourmet Pizzas",
    "Sides & Appetizers",
    "Beverages & Desserts",
];
const ITEM_STATUSES = ["pending", "approved", "rejected", "inactive"];
const ORDER_STATUSES = ["pending", "accepted", "rejected", "cancelled"];
const ACTIVE_ORDER_STATUSES = ["pending", "accepted"];
const USER_ROLES = ["customer", "vendor", "admin"];

// Better Auth may store _id as an ObjectId or as text, so match either
const userIdFilter = (id) => ({ _id: { $in: [new ObjectId(id), id] } });

function parseItem(body) {
    const { itemName, category, price, location, description, images } = body;

    if (![itemName, location, description].every(isText)) return { error: "All fields are required" };
    if (!ALLOWED_CATEGORIES.includes(category)) return { error: "Invalid category" };

    const numericPrice = Number(price);
    if (!Number.isFinite(numericPrice) || numericPrice <= 0) return { error: "Price must be a number above 0" };

    if (
        !Array.isArray(images) ||
        images.length < 1 ||
        images.length > 4 ||
        !images.every((u) => typeof u === "string" && /^https:\/\//.test(u))
    ) {
        return { error: "Provide 1 to 4 image links" };
    }

    return {
        data: {
            itemName: itemName.trim(),
            category,
            price: numericPrice,
            location: location.trim(),
            description: description.trim(),
            images: [...new Set(images)],
        },
    };
}

// Bangladesh date as YYYY-MM-DD, so "today" is right whatever timezone the server runs in
const todayInDhaka = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Dhaka" });

const isValidDate = (s) =>
    typeof s === "string" &&
    /^\d{4}-\d{2}-\d{2}$/.test(s) &&
    !Number.isNaN(Date.parse(s)) &&
    new Date(s).toISOString().slice(0, 10) === s; // rejects impossible dates like 2026-02-31

const groupByStatus = (collection, match) =>
    collection.aggregate([{ $match: match }, { $group: { _id: "$status", count: { $sum: 1 } } }]).toArray();

// turns [{ _id: "pending", count: 2 }] into { pending: 2, approved: 0, ... }
const toCounts = (rows, keys) => Object.fromEntries(keys.map((k) => [k, rows.find((r) => r._id === k)?.count ?? 0]));
const sum = (counts) => Object.values(counts).reduce((a, b) => a + b, 0);

/* ---------- public: menu ---------- */

app.get("/menu-items", async (req, res) => {
    try {
        const { search = "", category, location, sort } = req.query;

        const filter = { status: "approved" };
        if (search.trim()) filter.itemName = { $regex: escapeRegex(search.trim()), $options: "i" };
        if (category) filter.category = category;
        if (location) filter.location = location;

        let sortOption = {};
        if (sort === "price-asc") sortOption = { price: 1 };
        if (sort === "price-desc") sortOption = { price: -1 };

        res.json(await markPremium(await menuItems.find(filter).sort(sortOption).toArray()));
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: "Failed to load menu items" });
    }
});

app.get("/menu-items/:id", async (req, res) => {
    try {
        const { id } = req.params;
        if (!ObjectId.isValid(id)) return res.status(404).json({ message: "Item not found" });

        const item = await menuItems.findOne({ _id: new ObjectId(id), status: "approved" });
        if (!item) return res.status(404).json({ message: "Item not found" });

        const [marked] = await markPremium([item]);
        res.json(marked);
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: "Failed to load item" });
    }
});

/* ---------- vendor: menu items ---------- */

app.get("/vendor/menu-items", ...asVendor, async (req, res) => {
    try {
        res.json(await menuItems.find({ vendorId: req.user.id }).sort({ createdAt: -1 }).toArray());
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: "Failed to load your items" });
    }
});

app.get("/vendor/menu-items/:id", ...asVendor, async (req, res) => {
    try {
        const { id } = req.params;
        if (!ObjectId.isValid(id)) return res.status(404).json({ message: "Item not found" });

        const item = await menuItems.findOne({ _id: new ObjectId(id), vendorId: req.user.id });
        if (!item) return res.status(404).json({ message: "Item not found" });

        res.json(item);
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: "Failed to load item" });
    }
});

// TODO (Stripe step): enforce the 3 active item limit on the free plan
app.post("/menu-items", ...asVendor, async (req, res) => {
    try {
        const { data, error } = parseItem(req.body);
        if (error) return res.status(400).json({ message: error });

        const result = await menuItems.insertOne({
            ...data,
            vendorId: req.user.id,
            vendorName: req.user.name,
            status: "pending", // set by the server, never taken from the client
            createdAt: new Date(),
        });
        res.status(201).json({ insertedId: result.insertedId });
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: "Failed to add item" });
    }
});

// editing sends the item back to review
app.put("/menu-items/:id", ...asVendor, async (req, res) => {
    try {
        const { id } = req.params;
        if (!ObjectId.isValid(id)) return res.status(404).json({ message: "Item not found" });

        const { data, error } = parseItem(req.body);
        if (error) return res.status(400).json({ message: error });

        const result = await menuItems.updateOne(
            { _id: new ObjectId(id), vendorId: req.user.id }, // ownership is part of the query
            { $set: { ...data, status: "pending", updatedAt: new Date() } }
        );
        if (result.matchedCount === 0) return res.status(404).json({ message: "Item not found" });

        res.json({ message: "Item updated and sent for review" });
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: "Failed to update item" });
    }
});

// TODO (Stripe step): enforce the 3 active item limit when re-activating on the free plan
app.patch("/menu-items/:id/availability", ...asVendor, async (req, res) => {
    try {
        const { id } = req.params;
        const { active } = req.body;

        if (!ObjectId.isValid(id)) return res.status(404).json({ message: "Item not found" });
        if (typeof active !== "boolean") return res.status(400).json({ message: "active (true/false) is required" });

        const from = active ? "inactive" : "approved";
        const to = active ? "approved" : "inactive";

        const result = await menuItems.updateOne(
            { _id: new ObjectId(id), vendorId: req.user.id, status: from },
            { $set: { status: to } }
        );
        if (result.matchedCount === 0) return res.status(404).json({ message: "Item not found or can't be changed" });

        res.json({ status: to });
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: "Failed to update availability" });
    }
});

app.delete("/menu-items/:id", ...asVendor, async (req, res) => {
    try {
        const { id } = req.params;
        if (!ObjectId.isValid(id)) return res.status(404).json({ message: "Item not found" });

        const result = await menuItems.deleteOne({ _id: new ObjectId(id), vendorId: req.user.id });
        if (result.deletedCount === 0) return res.status(404).json({ message: "Item not found" });

        res.json({ message: "Item deleted" });
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: "Failed to delete item" });
    }
});

/* ---------- admin: menu items ---------- */

app.get("/admin/menu-items", ...asAdmin, async (req, res) => {
    try {
        const { status } = req.query;
        const filter = ITEM_STATUSES.includes(status) ? { status } : {};
        res.json(await menuItems.find(filter).sort({ createdAt: -1 }).toArray());
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: "Failed to load items" });
    }
});

app.patch("/menu-items/:id/status", ...asAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const { status } = req.body;

        if (!ObjectId.isValid(id)) return res.status(404).json({ message: "Item not found" });
        if (!["approved", "rejected"].includes(status)) {
            return res.status(400).json({ message: "Status must be approved or rejected" });
        }

        const result = await menuItems.updateOne({ _id: new ObjectId(id), status: { $ne: "inactive" } }, { $set: { status, reviewedAt: new Date() } });
        if (result.matchedCount === 0) return res.status(404).json({ message: "Item not found" });

        res.json({ message: `Item ${status}` });
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: "Failed to update item" });
    }
});

/* ---------- customer: orders ---------- */

app.post("/orders", ...asCustomer, async (req, res) => {
    try {
        const { itemId, deliveryDate, deliveryAddress, message = "" } = req.body;
        const customerId = req.user.id;

        if (!ObjectId.isValid(itemId)) return res.status(400).json({ message: "Invalid order request" });
        if (!isValidDate(deliveryDate)) return res.status(400).json({ message: "Choose a valid delivery date" });
        if (deliveryDate < todayInDhaka()) return res.status(400).json({ message: "Delivery date can't be in the past" });
        if (!isText(deliveryAddress) || deliveryAddress.trim().length < 5 || deliveryAddress.length > 300) {
            return res.status(400).json({ message: "Enter a full delivery address (5 to 300 characters)" });
        }
        if (typeof message !== "string" || message.length > 500) {
            return res.status(400).json({ message: "Message must be under 500 characters" });
        }

        // the item decides who the vendor is, and only approved items can be ordered
        const item = await menuItems.findOne({ _id: new ObjectId(itemId), status: "approved" });
        if (!item) return res.status(404).json({ message: "This item isn't available" });
        if (!item.vendorId) return res.status(409).json({ message: "This item can't be ordered yet" });
        if (item.vendorId === customerId) return res.status(403).json({ message: "You can't order your own item" });

        // no second active order for the same item and delivery date
        const duplicate = await orders.findOne({
            itemId: item._id,
            customerId,
            deliveryDate,
            status: { $in: ACTIVE_ORDER_STATUSES },
        });
        if (duplicate) {
            return res.status(409).json({ message: "You already have an active order for this item on that date" });
        }

        const result = await orders.insertOne({
            itemId: item._id,
            vendorId: item.vendorId,
            customerId,
            deliveryDate,
            deliveryAddress: deliveryAddress.trim(),
            message: message.trim(),
            status: "pending", // always set by the server
            createdAt: new Date(),
        });
        res.status(201).json({ insertedId: result.insertedId });
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: "Failed to place order" });
    }
});

app.get("/customer/orders", ...asCustomer, async (req, res) => {
    try {
        const result = await orders
            .aggregate([
                { $match: { customerId: req.user.id } },
                { $sort: { createdAt: -1 } },
                { $lookup: { from: "menuItems", localField: "itemId", foreignField: "_id", as: "item" } },
                { $unwind: { path: "$item", preserveNullAndEmptyArrays: true } },
                {
                    $project: {
                        itemId: 1, vendorId: 1, deliveryDate: 1, deliveryAddress: 1, message: 1, status: 1,
                        createdAt: 1, reviewedAt: 1, cancelledAt: 1,
                        "item.itemName": 1, "item.images": 1, "item.vendorName": 1, "item.price": 1,
                    },
                },
            ])
            .toArray();

        res.json(result);
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: "Failed to load your orders" });
    }
});

app.patch("/orders/:id/cancel", ...asCustomer, async (req, res) => {
    try {
        const { id } = req.params;
        if (!ObjectId.isValid(id)) return res.status(404).json({ message: "Order not found" });

        // ownership AND "still pending" are both part of the query
        const result = await orders.updateOne(
            { _id: new ObjectId(id), customerId: req.user.id, status: "pending" },
            { $set: { status: "cancelled", cancelledAt: new Date() } }
        );

        if (result.matchedCount === 0) {
            const existing = await orders.findOne({ _id: new ObjectId(id), customerId: req.user.id });
            if (!existing) return res.status(404).json({ message: "Order not found" });
            return res.status(409).json({ message: `Only pending orders can be cancelled (this one is ${existing.status})` });
        }

        res.json({ status: "cancelled" });
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: "Failed to cancel order" });
    }
});

/* ---------- vendor: orders ---------- */

app.get("/vendor/orders", ...asVendor, async (req, res) => {
    try {
        const list = await orders
            .aggregate([
                { $match: { vendorId: req.user.id } },
                { $sort: { createdAt: -1 } },
                { $lookup: { from: "menuItems", localField: "itemId", foreignField: "_id", as: "item" } },
                { $unwind: { path: "$item", preserveNullAndEmptyArrays: true } },
                {
                    $project: {
                        itemId: 1, customerId: 1, deliveryDate: 1, deliveryAddress: 1, message: 1, status: 1,
                        createdAt: 1, reviewedAt: 1, cancelledAt: 1,
                        "item.itemName": 1, "item.images": 1, "item.price": 1,
                    },
                },
            ])
            .toArray();

        // attach customer details from Better Auth's user collection
        const ids = [...new Set(list.map((o) => o.customerId))];
        const objectIds = ids.filter((id) => ObjectId.isValid(id)).map((id) => new ObjectId(id));
        const found = await users
            .find({ $or: [{ _id: { $in: objectIds } }, { _id: { $in: ids } }] }, { projection: { name: 1, email: 1, image: 1 } })
            .toArray();
        const byId = new Map(found.map((u) => [String(u._id), u]));

        res.json(
            list.map((o) => {
                const u = byId.get(o.customerId);
                return { ...o, customer: u ? { name: u.name, email: u.email, image: u.image } : null };
            })
        );
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: "Failed to load orders" });
    }
});

app.patch("/orders/:id/status", ...asVendor, async (req, res) => {
    try {
        const { id } = req.params;
        const { status } = req.body;

        if (!ObjectId.isValid(id)) return res.status(404).json({ message: "Order not found" });
        if (!["accepted", "rejected"].includes(status)) {
            return res.status(400).json({ message: "Status must be accepted or rejected" });
        }

        // this vendor's order, and still pending: all part of one update
        const result = await orders.updateOne(
            { _id: new ObjectId(id), vendorId: req.user.id, status: "pending" },
            { $set: { status, reviewedAt: new Date() } }
        );

        if (result.matchedCount === 0) {
            const existing = await orders.findOne({ _id: new ObjectId(id), vendorId: req.user.id });
            if (!existing) return res.status(404).json({ message: "Order not found" });
            return res.status(409).json({ message: `This order is already ${existing.status}` });
        }

        res.json({ status });
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: "Failed to update order" });
    }
});

/* ---------- admin: users ---------- */

app.get("/admin/users", ...asAdmin, async (req, res) => {
    try {
        const { search = "", role } = req.query;
        const filter = {};

        if (search.trim()) {
            const pattern = { $regex: escapeRegex(search.trim()), $options: "i" };
            filter.$or = [{ name: pattern }, { email: pattern }];
        }
        if (USER_ROLES.includes(role)) {
            // accounts created before the role field existed count as customers
            filter.role = role === "customer" ? { $in: ["customer", null] } : role;
        }

        const result = await users
            .find(filter, { projection: { name: 1, email: 1, image: 1, role: 1, isBlocked: 1, createdAt: 1 } })
            .sort({ createdAt: -1 })
            .limit(200)
            .toArray();

        res.json(result);
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: "Failed to load users" });
    }
});

app.patch("/admin/users/:id/block", ...asAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const { blocked } = req.body;

        if (!ObjectId.isValid(id)) return res.status(404).json({ message: "User not found" });
        if (typeof blocked !== "boolean") return res.status(400).json({ message: "blocked must be true or false" });

        // admins can never be blocked, and that rule is part of the query itself
        const result = await users.updateOne(
            { ...userIdFilter(id), role: { $ne: "admin" } },
            { $set: { isBlocked: blocked, updatedAt: new Date() } }
        );

        if (result.matchedCount === 0) {
            const existing = await users.findOne(userIdFilter(id), { projection: { role: 1 } });
            if (!existing) return res.status(404).json({ message: "User not found" });
            return res.status(403).json({ message: "Admin accounts can't be blocked" });
        }

        res.json({ isBlocked: blocked });
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: "Failed to update user" });
    }
});

/* ---------- dashboard overviews ---------- */

app.get("/vendor/overview", ...asVendor, async (req, res) => {
    try {
        const vendorId = req.user.id;

        const [itemRows, orderRows, vendor] = await Promise.all([
            groupByStatus(menuItems, { vendorId }),
            groupByStatus(orders, { vendorId }),
            ObjectId.isValid(vendorId) ? users.findOne(userIdFilter(vendorId), { projection: { subscriptionPlan: 1 } }) : null,
        ]);

        const items = toCounts(itemRows, ITEM_STATUSES);

        res.json({
            totalItems: sum(items),
            activeItems: items.approved, // "active" means approved and visible
            items,
            orders: toCounts(orderRows, ORDER_STATUSES),
            plan: vendor?.subscriptionPlan ?? "free",
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: "Failed to load overview" });
    }
});

app.get("/customer/overview", ...asCustomer, async (req, res) => {
    try {
        const counts = toCounts(await groupByStatus(orders, { customerId: req.user.id }), ORDER_STATUSES);
        res.json({ total: sum(counts), orders: counts });
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: "Failed to load overview" });
    }
});

app.get("/admin/overview", ...asAdmin, async (req, res) => {
    try {
        const [totalUsers, vendors, customers, admins, itemRows, orderRows, totalTransactions] = await Promise.all([
            users.countDocuments(),
            users.countDocuments({ role: "vendor" }),
            users.countDocuments({ role: { $in: ["customer", null] } }), // accounts without a role count as customers
            users.countDocuments({ role: "admin" }),
            groupByStatus(menuItems, {}),
            groupByStatus(orders, {}),
            transactions.countDocuments(),
        ]);

        const items = toCounts(itemRows, ITEM_STATUSES);

        res.json({
            totalUsers, vendors, customers, admins,
            totalItems: sum(items),
            pendingItems: items.pending,
            items,
            orders: toCounts(orderRows, ORDER_STATUSES),
            totalTransactions,
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: "Failed to load overview" });
    }
});

/* ---------- misc ---------- */

app.get("/", (req, res) => {
    res.send("pizza hub server is hubbing!");
});

app.use((req, res) => res.status(404).json({ message: "Not found" }));

// bad JSON bodies and other unexpected errors come back as JSON, not HTML
app.use((err, req, res, next) => {
    const status = err.status && err.status < 500 ? err.status : 500;
    if (status === 500) console.error(err);
    res.status(status).json({ message: status === 500 ? "Something went wrong" : "Invalid request" });
});

app.listen(PORT, () => {
    console.log(`Server is running on port ${PORT}`);
});


export default app;