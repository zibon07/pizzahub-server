# PizzaHub (Server)

REST API for PizzaHub, a pizza ordering and delivery platform.

## Links

- Live API: `ADD_LIVE_SERVER_URL`
- Server repository: `ADD_SERVER_REPO_URL`
- Client repository: `ADD_CLIENT_REPO_URL`
- Live site: `ADD_LIVE_CLIENT_URL`

## Features

- JWT verification and role based access for customer, vendor and admin
- Blocked users are rejected on every protected route
- Ownership checks on item and order changes
- Server side validation, and no duplicate active order for the same item and date
- Stripe subscription verification and webhooks, with a free plan item limit

## Tech stack

Express, MongoDB. Packages: `express`, `cors`, `dotenv`, `mongodb`, `jose`, `stripe`

## Run locally

```bash
git clone ADD_SERVER_REPO_URL
cd pizzahub-server
npm install
cp .env.example .env   # then fill in the values
npm run dev            # http://localhost:5000
```

Forward Stripe webhooks in a second terminal:

```bash
stripe listen --events checkout.session.completed,invoice.paid,invoice.payment_failed,customer.subscription.updated,customer.subscription.deleted --forward-to localhost:5000/stripe/webhook
```

## Environment variables

```
DB_USERNAME
DB_PASSWORD
AUTH_URL
CLIENT_URL
STRIPE_SECRET_KEY
STRIPE_WEBHOOK_SECRET
```

## Middleware flow (JWT challenge)

1. `requireAuth` reads the Bearer token.
2. The signature, expiry, issuer and audience are checked against the client's public keys (`/api/auth/jwks`). Failure returns **401**.
3. The user is loaded from the database by the token's `sub`. A blocked user gets **403**.
4. `requireRole` compares the role from the database. A wrong role returns **403**.
5. Routes use `req.user.id`, never an id sent by the client.

## API

| Method | Route | Access |
|---|---|---|
| GET | `/menu-items`, `/menu-items/:id`, `/featured-items` | Public |
| GET | `/vendor/menu-items`, `/vendor/menu-items/:id` | Vendor |
| POST | `/menu-items` | Vendor |
| PUT, DELETE | `/menu-items/:id` | Vendor (owner) |
| PATCH | `/menu-items/:id/availability` | Vendor (owner) |
| GET | `/vendor/orders`, `/vendor/overview`, `/vendor/subscription` | Vendor |
| PATCH | `/orders/:id/status` | Vendor (owner) |
| POST | `/payments/checkout-verify`, `/billing/cancel` | Vendor |
| POST | `/orders` | Customer |
| GET | `/customer/orders`, `/customer/overview` | Customer |
| PATCH | `/orders/:id/cancel` | Customer (owner) |
| GET | `/admin/menu-items`, `/admin/users`, `/admin/overview`, `/admin/transactions` | Admin |
| PATCH | `/menu-items/:id/status`, `/admin/users/:id/block` | Admin |
| POST | `/stripe/webhook` | Stripe signature |