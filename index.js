import express from "express";
import cors from "cors";

const app = express();

const PORT = process.env.PORT || 5000;

// Middleware
app.use(express.json());
app.use(cors()); 

app.get("/", (req, res) => {
  res.send("pizza hub server is hubbing!");
});


app.listen(PORT, () => {
  console.log(`Server is running on port ${PORT}`);
});