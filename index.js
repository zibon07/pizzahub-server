import 'dotenv/config'
import express from "express";
import cors from "cors";
import { MongoClient, ObjectId } from 'mongodb';

const app = express();

const PORT = process.env.PORT || 5000;

// Middleware
app.use(express.json());
app.use(cors());


const client = new MongoClient(`mongodb+srv://${process.env.DB_USERNAME}:${process.env.DB_PASSWORD}@cluster0.o8bkmbg.mongodb.net/`);

export async function connectToMongoDB() {
    try {
        await client.connect();
        console.log("You successfully connected to MongoDB!");
        return client;
    } catch (err) {
        console.dir(err);
    }
}
await connectToMongoDB();

const db = client.db("pizzahub")

const menuItems = db.collection("menuItems");
const orders = db.collection("orders");
const users = db.collection("user"); // Better Auth's user collection
const transactions = db.collection("transactions"); // stays empty until the Stripe step

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// get menu items with optional search, category, location, and sorting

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

        const result = await menuItems.find(filter).sort(sortOption).toArray();
        res.json(result);
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: "Failed to load menu items" });
    }
});

// get a single menu item by ID

app.get("/menu-items/:id", async (req, res) => {
    try {
        const { id } = req.params;
        if (!ObjectId.isValid(id)) return res.status(404).json({ message: "Item not found" });

        const item = await menuItems.findOne({ _id: new ObjectId(id), status: "approved" });
        if (!item) return res.status(404).json({ message: "Item not found" });

        res.json(item);
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: "Failed to load item" });
    }
});

// add a new menu item (vendor only, 3 free items limit)

const ALLOWED_CATEGORIES = [
    "Classic Pizzas",
    "Vegetarian Pizzas",
    "Meat Lovers",
    "Specialty / Gourmet Pizzas",
    "Sides & Appetizers",
    "Beverages & Desserts",
];

const isText = (v) => typeof v === "string" && v.trim().length > 0;


// 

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


// TODO: protect (vendor only), take vendor identity from the verified token, enforce the 3 active item limit
app.post("/menu-items", async (req, res) => {
    try {
        const { vendorId, vendorName } = req.body;
        if (![vendorId, vendorName].every(isText)) {
            return res.status(400).json({ message: "All fields are required" });
        }

        const { data, error } = parseItem(req.body);
        if (error) return res.status(400).json({ message: error });

        const doc = {
            ...data,
            vendorId,
            vendorName: vendorName.trim(),
            status: "pending", // set by the server, never taken from the client
            createdAt: new Date(),
        };

        const result = await menuItems.insertOne(doc);
        res.status(201).json({ insertedId: result.insertedId });
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: "Failed to add item" });
    }
});

// get all menu items for admin review, with optional status filter

const STATUSES = ["pending", "approved", "rejected"];

// TODO: protect (admin only)
app.get("/admin/menu-items", async (req, res) => {
    try {
        const { status } = req.query;
        const filter = STATUSES.includes(status) ? { status } : {};
        const result = await menuItems.find(filter).sort({ createdAt: -1 }).toArray();
        res.json(result);
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: "Failed to load items" });
    }
});

// update the status of a menu item (admin only, approve or reject)

// TODO: protect (admin only)
app.patch("/menu-items/:id/status", async (req, res) => {
    try {
        const { id } = req.params;
        const { status } = req.body;

        if (!ObjectId.isValid(id)) return res.status(404).json({ message: "Item not found" });
        if (!["approved", "rejected"].includes(status)) {
            return res.status(400).json({ message: "Status must be approved or rejected" });
        }

        const result = await menuItems.updateOne(
            { _id: new ObjectId(id) },
            { $set: { status, reviewedAt: new Date() } }
        );
        if (result.matchedCount === 0) return res.status(404).json({ message: "Item not found" });

        res.json({ message: `Item ${status}` });
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: "Failed to update item" });
    }
});


// get all menu items for a specific vendor, sorted by creation date


// TODO: protect (vendor only), take vendorId from the verified token
app.get("/vendor/menu-items", async (req, res) => {
    try {
        const { vendorId } = req.query;
        if (!vendorId) return res.status(400).json({ message: "vendorId is required" });

        const result = await menuItems.find({ vendorId }).sort({ createdAt: -1 }).toArray();
        res.json(result);
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: "Failed to load your items" });
    }
});

// update the availability of a menu item (vendor only, active/inactive toggle)

// TODO: protect (vendor only), TODO: enforce the 3 active item limit when re-activating on the free plan
app.patch("/menu-items/:id/availability", async (req, res) => {
    try {
        const { id } = req.params;
        const { vendorId, active } = req.body;

        if (!ObjectId.isValid(id)) return res.status(404).json({ message: "Item not found" });
        if (!vendorId || typeof active !== "boolean") {
            return res.status(400).json({ message: "vendorId and active (true/false) are required" });
        }

        const from = active ? "inactive" : "approved";
        const to = active ? "approved" : "inactive";

        const result = await menuItems.updateOne(
            { _id: new ObjectId(id), vendorId, status: from },
            { $set: { status: to } }
        );
        if (result.matchedCount === 0) {
            return res.status(404).json({ message: "Item not found or can't be changed" });
        }

        res.json({ status: to });
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: "Failed to update availability" });
    }
});


// get a specific menu item for a vendor

// TODO: protect (vendor only)
app.get("/vendor/menu-items/:id", async (req, res) => {
    try {
        const { id } = req.params;
        const { vendorId } = req.query;
        if (!ObjectId.isValid(id) || !isText(vendorId)) return res.status(404).json({ message: "Item not found" });

        const item = await menuItems.findOne({ _id: new ObjectId(id), vendorId });
        if (!item) return res.status(404).json({ message: "Item not found" });

        res.json(item);
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: "Failed to load item" });
    }
});

// update a menu item (vendor only, sends for review again)

// TODO: protect (vendor only)
app.put("/menu-items/:id", async (req, res) => {
    try {
        const { id } = req.params;
        const { vendorId } = req.body;

        if (!ObjectId.isValid(id)) return res.status(404).json({ message: "Item not found" });
        if (!isText(vendorId)) return res.status(400).json({ message: "vendorId is required" });

        const { data, error } = parseItem(req.body);
        if (error) return res.status(400).json({ message: error });

        const result = await menuItems.updateOne(
            { _id: new ObjectId(id), vendorId }, // ownership is part of the query
            { $set: { ...data, status: "pending", updatedAt: new Date() } }
        );
        if (result.matchedCount === 0) return res.status(404).json({ message: "Item not found" });

        res.json({ message: "Item updated and sent for review" });
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: "Failed to update item" });
    }
});



// delete a menu item (vendor only)

// TODO: protect (vendor only)
app.delete("/menu-items/:id", async (req, res) => {
    try {
        const { id } = req.params;
        const { vendorId } = req.query;

        if (!ObjectId.isValid(id)) return res.status(404).json({ message: "Item not found" });
        if (!isText(vendorId)) return res.status(400).json({ message: "vendorId is required" });

        const result = await menuItems.deleteOne({ _id: new ObjectId(id), vendorId });
        if (result.deletedCount === 0) return res.status(404).json({ message: "Item not found" });

        res.json({ message: "Item deleted" });
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: "Failed to delete item" });
    }
});


// order a menu item (customer only, one active order per item per date)





// Bangladesh date as YYYY-MM-DD, so "today" is right whatever timezone the server runs in
const todayInDhaka = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Dhaka" });

const isValidDate = (s) =>
    typeof s === "string" &&
    /^\d{4}-\d{2}-\d{2}$/.test(s) &&
    !Number.isNaN(Date.parse(s)) &&
    new Date(s).toISOString().slice(0, 10) === s; // rejects impossible dates like 2026-02-31


// TODO: protect (customer only), take customerId from the verified token
app.post("/orders", async (req, res) => {
    try {
        const { itemId, customerId, deliveryDate, deliveryAddress, message = "" } = req.body;

        if (!ObjectId.isValid(itemId) || !isText(customerId)) {
            return res.status(400).json({ message: "Invalid order request" });
        }
        if (!isValidDate(deliveryDate)) {
            return res.status(400).json({ message: "Choose a valid delivery date" });
        }
        if (deliveryDate < todayInDhaka()) {
            return res.status(400).json({ message: "Delivery date can't be in the past" });
        }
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
        if (item.vendorId === customerId) {
            return res.status(403).json({ message: "You can't order your own item" });
        }
        const ACTIVE_ORDER_STATUSES = ["pending", "accepted"];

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

        const doc = {
            itemId: item._id,
            vendorId: item.vendorId,
            customerId,
            deliveryDate,
            deliveryAddress: deliveryAddress.trim(),
            message: message.trim(),
            status: "pending", // always set by the server
            createdAt: new Date(),
        };

        const result = await orders.insertOne(doc);
        res.status(201).json({ insertedId: result.insertedId });
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: "Failed to place order" });
    }
});


// get all orders for a specific customer, sorted by creation date


// TODO: protect (customer only), take customerId from the verified token
app.get("/customer/orders", async (req, res) => {
    try {
        const { customerId } = req.query;
        if (!isText(customerId)) return res.status(400).json({ message: "customerId is required" });

        const result = await orders
            .aggregate([
                { $match: { customerId } },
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

// cancel an order (customer only)

// TODO: protect (customer only)
app.patch("/orders/:id/cancel", async (req, res) => {
    try {
        const { id } = req.params;
        const { customerId } = req.body;

        if (!ObjectId.isValid(id)) return res.status(404).json({ message: "Order not found" });
        if (!isText(customerId)) return res.status(400).json({ message: "customerId is required" });

        // ownership AND "still pending" are both part of the query
        const result = await orders.updateOne(
            { _id: new ObjectId(id), customerId, status: "pending" },
            { $set: { status: "cancelled", cancelledAt: new Date() } }
        );

        if (result.matchedCount === 0) {
            const existing = await orders.findOne({ _id: new ObjectId(id), customerId });
            if (!existing) return res.status(404).json({ message: "Order not found" });
            return res.status(409).json({ message: `Only pending orders can be cancelled (this one is ${existing.status})` });
        }

        res.json({ status: "cancelled" });
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: "Failed to cancel order" });
    }
});


// get all orders for a specific vendor, sorted by creation date


// TODO: protect (vendor only), take vendorId from the verified token
app.get("/vendor/orders", async (req, res) => {
    try {
        const { vendorId } = req.query;
        if (!isText(vendorId)) return res.status(400).json({ message: "vendorId is required" });

        const list = await orders
            .aggregate([
                { $match: { vendorId } },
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

// update the status of an order (vendor only, accept or reject)

// TODO: protect (vendor only)
app.patch("/orders/:id/status", async (req, res) => {
    try {
        const { id } = req.params;
        const { vendorId, status } = req.body;

        if (!ObjectId.isValid(id)) return res.status(404).json({ message: "Order not found" });
        if (!isText(vendorId)) return res.status(400).json({ message: "vendorId is required" });
        if (!["accepted", "rejected"].includes(status)) {
            return res.status(400).json({ message: "Status must be accepted or rejected" });
        }

        // this vendor's order, and still pending: all part of one update
        const result = await orders.updateOne(
            { _id: new ObjectId(id), vendorId, status: "pending" },
            { $set: { status, reviewedAt: new Date() } }
        );

        if (result.matchedCount === 0) {
            const existing = await orders.findOne({ _id: new ObjectId(id), vendorId });
            if (!existing) return res.status(404).json({ message: "Order not found" });
            return res.status(409).json({ message: `This order is already ${existing.status}` });
        }

        res.json({ status });
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: "Failed to update order" });
    }
});


// get all users with optional search and role filter (admin only)


const USER_ROLES = ["customer", "vendor", "admin"];

// Better Auth may store _id as an ObjectId or as text, so match either
const userIdFilter = (id) => ({ _id: { $in: [new ObjectId(id), id] } });

// TODO: protect (admin only)
app.get("/admin/users", async (req, res) => {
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

// TODO: protect (admin only)
app.patch("/admin/users/:id/block", async (req, res) => {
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


// get an overview of items and orders for a vendor, customer, or admin

const ITEM_STATUSES = ["pending", "approved", "rejected", "inactive"];
const ORDER_STATUSES = ["pending", "accepted", "rejected", "cancelled"];

const groupByStatus = (collection, match) =>
    collection.aggregate([{ $match: match }, { $group: { _id: "$status", count: { $sum: 1 } } }]).toArray();

// turns [{ _id: "pending", count: 2 }] into { pending: 2, approved: 0, ... }
const toCounts = (rows, keys) =>
    Object.fromEntries(keys.map((k) => [k, rows.find((r) => r._id === k)?.count ?? 0]));

const sum = (counts) => Object.values(counts).reduce((a, b) => a + b, 0);

// vendor overview includes total items, active items, orders by status, and subscription plan

// TODO: protect (vendor only), take vendorId from the verified token
app.get("/vendor/overview", async (req, res) => {
    try {
        const { vendorId } = req.query;
        if (!isText(vendorId)) return res.status(400).json({ message: "vendorId is required" });

        const [itemRows, orderRows, vendor] = await Promise.all([
            groupByStatus(menuItems, { vendorId }),
            groupByStatus(orders, { vendorId }),
            ObjectId.isValid(vendorId)
                ? users.findOne(userIdFilter(vendorId), { projection: { subscriptionPlan: 1 } })
                : null,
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


// customer overview includes total orders and orders by status

// TODO: protect (customer only), take customerId from the verified token
app.get("/customer/overview", async (req, res) => {
    try {
        const { customerId } = req.query;
        if (!isText(customerId)) return res.status(400).json({ message: "customerId is required" });

        const counts = toCounts(await groupByStatus(orders, { customerId }), ORDER_STATUSES);
        res.json({ total: sum(counts), orders: counts });
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: "Failed to load overview" });
    }
});

// admin overview includes total users, items, orders, and transactions

// TODO: protect (admin only)
app.get("/admin/overview", async (req, res) => {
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


app.get("/", (req, res) => {
    res.send("pizza hub server is hubbing!");
});


app.listen(PORT, () => {
    console.log(`Server is running on port ${PORT}`);
});