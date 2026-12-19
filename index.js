import 'dotenv/config'
import express from "express";
import cors from "cors";
import { MongoClient } from 'mongodb';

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

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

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

app.get("/", (req, res) => {
    res.send("pizza hub server is hubbing!");
});


app.listen(PORT, () => {
    console.log(`Server is running on port ${PORT}`);
});