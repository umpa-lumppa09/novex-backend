FROM node:24-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY server.mjs sweep.mjs signer.mjs direct.mjs shared-invoices.mjs gas-funding.mjs gas-return.mjs contract-deposits.mjs withdrawals.mjs account-assets.mjs email-accounts.mjs paid-nodes.mjs telegram.mjs ./
COPY withdrawal-rejection-email.mjs withdrawal-rejected.html ./

COPY preview-withdrawal-email.mjs card-otp.mjs ./
COPY withdrawal-email-images/ ./withdrawal-email-images/

ENV NODE_ENV=production
CMD ["node", "server.mjs"]
