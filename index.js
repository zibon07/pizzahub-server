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

// Call this only when your application terminates
// export async function disconnectFromMongoDB() {
//     await client.close();
// }


app.get("/", (req, res) => {
    res.send("pizza hub server is hubbing!");
});


app.listen(PORT, () => {
    console.log(`Server is running on port ${PORT}`);
});