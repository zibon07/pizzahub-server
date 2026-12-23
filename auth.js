import { createRemoteJWKSet, jwtVerify } from "jose";
import { ObjectId } from "mongodb";

export function createAuth(users) {
    const AUTH_URL = process.env.AUTH_URL;
    const JWKS = createRemoteJWKSet(new URL(`${AUTH_URL}/api/auth/jwks`)); // fetches the public keys, then caches them

    const requireAuth = async (req, res, next) => {
        try {
            const header = req.headers.authorization ?? "";
            const token = header.startsWith("Bearer ") ? header.slice(7) : null;
            if (!token) return res.status(401).json({ message: "Please sign in" });

            let payload;
            try {
                ({ payload } = await jwtVerify(token, JWKS, {
                    issuer: AUTH_URL,
                    audience: AUTH_URL,
                    algorithms: ["EdDSA"], // must match the "alg" you saw in the token header
                }));
            } catch {
                return res.status(401).json({ message: "Your session has expired. Please sign in again." });
            }

            const id = payload.sub;
            if (!ObjectId.isValid(id)) return res.status(401).json({ message: "Invalid token" });

            // the token says who; the database says what they may do right now
            const user = await users.findOne(
                { _id: { $in: [new ObjectId(id), id] } },
                { projection: { name: 1, email: 1, role: 1, isBlocked: 1 } }
            );
            if (!user) return res.status(401).json({ message: "Account not found" });
            if (user.isBlocked) return res.status(403).json({ message: "Your account has been blocked" });

            req.user = { id: String(user._id), name: user.name, email: user.email, role: user.role ?? "customer" };
            next();
        } catch (err) {
            console.error(err);
            res.status(500).json({ message: "Authentication failed" });
        }
    };

    const requireRole = (...roles) => (req, res, next) =>
        roles.includes(req.user?.role) ? next() : res.status(403).json({ message: "You don't have access to this" });

    return { requireAuth, requireRole };
}