# DoubleZero Optimistic Payment Service

An automated service that deposits validator fees to the DoubleZero revenue distribution program on Solana.

## Overview

This service automatically:
1. Fetches validator income data (base fees + priority fees) from the previous epoch using the VX API
2. Calculates 5% of the total fees (DoubleZero's fee)
3. Deposits the calculated amount to the validator's DoubleZero deposit account

### Epoch Payment Rules

- **First Payable Epoch**: 859 (payments started in epoch 860)
- **Payment Timing**: Can only pay for an epoch **after** it has completed
- **Current Payable Epoch**: Always `current_epoch - 1`
- **Grace Period**: DoubleZero has a 1-epoch grace period
- **Payment Window**: Payments for epoch N are due during epoch N+1

**Example**: During epoch 860, you pay for epoch 859's fees.

## How It Works

### Deposit Account Derivation

The deposit account is derived using a Program Derived Address (PDA):
- Seeds: `["solana_validator_deposit", validator_identity_pubkey]`
- Program ID: `dzrevZC94tBLwuHw1dyynZxaXTWyp7yocsinyEVPtt4`

**Important**: The PDA is derived from the **validator's identity key**

### Fee Collection Flow

1. **Epoch Income Retrieval**: Uses VX API (`https://api.vx.tools/epochs/income`) to fetch accurate base and priority fees for the previous epoch
2. **Fee Calculation**: Calculates 5% of total fees (base fees + priority fees)
3. **Balance Check**: Checks deposit PDA balance to see if payment is already sufficient (expected amount + safety buffer)
4. **Safety Buffer**: Maintains rent-exempt minimum, and one additional lamport (`0.00161472 + 0.000000001 = 0.001614721 SOL`) as buffer
5. **Smart Deposit**: Only deposits if balance is insufficient, regardless of payment source (handles charitable donations during epoch)
6. **Payer Balance Verification**: Ensures payer has sufficient balance before attempting deposit

### Intelligent Shortfall-Based Payments

The service uses a dual-check system with smart shortfall calculation:

**Step 1: Analyze Deposits During Current Epoch**
- Scans transactions on the deposit PDA since the start of the current epoch
- Sums all SOL transfers **into** the deposit address
- Calculates shortfall: `expected_payment - deposited_this_epoch`

**Step 2: Verify Minimum Balance Requirement**
- Ensures deposit PDA has at least: `expected_payment + (0.001614721 SOL)`
- First `0.00161472 SOL`: Rent-exempt minimum (never withdrawn)
- Second `0.000000001 SOL`: Safety buffer for miscalculations
- Total safety buffer: `0.001614721 SOL`

**Payment Decision Logic:**

If both conditions are met, skip payment:
1. Deposited this epoch >= expected payment ✅
2. Total balance >= expected payment + `0.001614721 SOL` ✅

Otherwise, **deposit only the shortfall** (not the full amount):
- If `0.095 SOL` already deposited and `0.100 SOL` needed
- Deposit only: `0.005 SOL` (the difference)

**Benefits:**
- **Efficient**: Only deposits what's actually needed
- **Handles partial payments**: Works with charitable donations or multiple payers
- **Epoch-aware**: Tracks when payments were made
- **Withdrawal-proof**: DoubleZero can withdraw anytime; we only check current epoch deposits
- **No over-payment**: Never deposits more than necessary

## Configuration

The service uses `config.json` for configuration:

```json
{
  "rpcUrl": "https://mainnet.helius-rpc.com/?api-key=YOUR_KEY",
  "logLevel": "info",
  "keyPairs": [
    {
      "identityKey": "validator_identity_pubkey",
      "voteKey": "validator_vote_pubkey",
      "privateKey": [/* 64-byte secret key array */]
    }
  ]
}
```

### Configuration Fields

- `rpcUrl`: Solana RPC endpoint
- `logLevel`: Logging level (info, warn, error, debug)
- `keyPairs`: Array of validator configurations
  - `identityKey`: Validator identity public key (used for VX API lookup)
  - `voteKey`: Validator vote account public key (for reference)
  - `privateKey`: 64-byte secret key array for signing transactions (any funded wallet)

## Installation

1. Install dependencies:
```bash
yarn install
```

2. Create your `config.json` file with validator credentials

3. Test the service:
```bash
yarn start
```

## Systemd Service Setup

The service includes systemd configuration for automated execution:

### Files

- `dz-payment-bot.service`: Service definition
- `dz-payment-bot.timer`: Timer to run every 12 hours

### Installation

1. Copy files to systemd directory:
```bash
sudo cp dz-payment-bot.service /etc/systemd/system/
sudo cp dz-payment-bot.timer /etc/systemd/system/
```

2. Update paths in `dz-payment-bot.service` if needed:
```ini
WorkingDirectory=/home/ubuntu/dz-payment-bot
Environment=CONFIG_PATH=/home/ubuntu/dz-payment-bot/config.json
ExecStart=/home/ubuntu/.local/share/pnpm/tsx index.ts
```

3. Reload systemd and enable timer:
```bash
sudo systemctl daemon-reload
sudo systemctl enable dz-payment-bot.timer
sudo systemctl start dz-payment-bot.timer
```

4. Check status:
```bash
sudo systemctl status dz-payment-bot.timer
sudo systemctl list-timers dz-payment-bot.timer
```

5. View logs:
```bash
journalctl -u dz-payment-bot.service -f
```

## Schedule

The timer is configured to run:
- 5 minutes after boot
- Every 12 hours thereafter
- With a random delay of up to 60 seconds to prevent synchronized loads

## Manual Execution

To manually trigger a payment:
```bash
sudo systemctl start dz-payment-bot.service
```

Or run directly:
```bash
yarn start
```

## Output Example

**During Epoch 860 (First Payment - No Prior Deposits):**
```
🚀 Starting DoubleZero Optimistic Payment Service
Processing 1 validator(s)

=== Processing validator: phz1CRbEsCtFCh2Ro5tjyu588VU1WPMwW9BJS9yFNn2 ===
Vote key: phz34EcgWRCT9otPzRS2JtSzVHxQJk4SovqJvV1TQk8
Current epoch: 860, Payable epoch: 859
Fetching income data for epoch 859 for identity phz1CRbEsCtFCh2Ro5tjyu588VU1WPMwW9BJS9yFNn2
Epoch 859: Base fees: 1.234000000 SOL, Priority fees: 0.567000000 SOL
Total fees: 1.801000000 SOL
DoubleZero fee (5%): 0.090050001 SOL

Checking payment status for current epoch...
Checking deposits since slot 123456789 (start of current epoch)...
Total deposited this epoch: 0.000000000 SOL (0 transaction(s))

Deposit address current balance: 0.000000000 SOL
Expected payment for epoch: 0.090050001 SOL
Deposited during current epoch: 0.000000000 SOL
Minimum required balance: 0.091664721 SOL (payment + rent + 1 lamport)
❌ Payment needed:
   ✗ Deposited this epoch: 0.000000000 SOL < 0.090050001 SOL
      Shortfall to deposit: 0.090050001 SOL
   ✗ Total balance: 0.000000000 SOL < 0.091664721 SOL (needs: 0.091664721 SOL)

💰 Will deposit shortfall: 0.090050001 SOL
Payer balance: 5.432000000 SOL
Creating deposit transaction:
  From: <payer_wallet_pubkey>
  To: <deposit_pda_address>
  Validator Identity: phz1CRbEsCtFCh2Ro5tjyu588VU1WPMwW9BJS9yFNn2
  Amount: 0.090050001 SOL
Sending deposit transaction...
✅ Transaction successful for phz1CRbEsCtFCh2Ro5tjyu588VU1WPMwW9BJS9yFNn2
Transaction hash: 123xyz...

📊 Summary:
  ✅ Successful deposits: 1
  ❌ Failed deposits: 0
  📈 Total processed: 1

✨ All deposits completed successfully!
```

**During Epoch 859 (Before First Payment):**
```
🚀 Starting DoubleZero Optimistic Payment Service
Processing 1 validator(s)

=== Processing validator: phz1CRbEsCtFCh2Ro5tjyu588VU1WPMwW9BJS9yFNn2 ===
Vote key: phz34EcgWRCT9otPzRS2JtSzVHxQJk4SovqJvV1TQk8
Current epoch: 858, Payable epoch: 857
⏰ Payable epoch 857 is before first payable epoch 859
   First payment for epoch 859 will be due in epoch 860
   Skipping payment for now...

📊 Summary:
  ✅ Successful deposits: 0
  ❌ Failed deposits: 0
  📈 Total processed: 1

✨ All deposits completed successfully!
```

**Duplicate Prevention (service runs twice in same epoch):**
```
🚀 Starting DoubleZero Optimistic Payment Service
Processing 1 validator(s)

=== Processing validator: phz1CRbEsCtFCh2Ro5tjyu588VU1WPMwW9BJS9yFNn2 ===
Vote key: phz34EcgWRCT9otPzRS2JtSzVHxQJk4SovqJvV1TQk8
Current epoch: 860, Payable epoch: 859
Fetching income data for epoch 859 for identity phz1CRbEsCtFCh2Ro5tjyu588VU1WPMwW9BJS9yFNn2
Epoch 859: Base fees: 1.234000000 SOL, Priority fees: 0.567000000 SOL
Total fees: 1.801000000 SOL
DoubleZero fee (5%): 0.090050001 SOL

Checking payment status for current epoch...
Checking deposits since slot 123456789 (start of current epoch)...
  Found deposit: 0.090050001 SOL (tx: 123xyz...)
Total deposited this epoch: 0.090050001 SOL (1 transaction(s))

Deposit address current balance: 0.095000001 SOL
Expected payment for epoch: 0.090050001 SOL
Deposited during current epoch: 0.090050001 SOL
Minimum required balance: 0.091664721 SOL (payment + rent + 1 lamport)
✅ Payment sufficient:
   ✓ Deposited this epoch: 0.090050001 SOL >= 0.090050001 SOL
   ✓ Total balance: 0.095000001 SOL >= 0.093279440 SOL
⚠️  Deposit address already has sufficient balance for epoch 859, skipping payment...

📊 Summary:
  ✅ Successful deposits: 0
  ❌ Failed deposits: 0
  📈 Total processed: 1

✨ All deposits completed successfully!
```

**Partial Payment (charitable donation of 95%, we top up 5%):**
```
🚀 Starting DoubleZero Optimistic Payment Service
Processing 1 validator(s)

=== Processing validator: phz1CRbEsCtFCh2Ro5tjyu588VU1WPMwW9BJS9yFNn2 ===
Vote key: phz34EcgWRCT9otPzRS2JtSzVHxQJk4SovqJvV1TQk8
Current epoch: 860, Payable epoch: 859
Fetching income data for epoch 859 for identity phz1CRbEsCtFCh2Ro5tjyu588VU1WPMwW9BJS9yFNn2
Epoch 859: Base fees: 1.234000000 SOL, Priority fees: 0.567000000 SOL
Total fees: 1.801000000 SOL
DoubleZero fee (5%): 0.090050001 SOL

Checking payment status for current epoch...
Checking deposits since slot 123456789 (start of current epoch)...
  Found deposit: 0.085547500 SOL (tx: abc1234...)
Total deposited this epoch: 0.085547500 SOL (1 transaction(s))

Deposit address current balance: 0.088000000 SOL
Expected payment for epoch: 0.090050001 SOL
Deposited during current epoch: 0.085547500 SOL
Minimum required balance: 0.091664721 SOL (payment + rent + 1 lamport)
❌ Payment needed:
   ✗ Deposited this epoch: 0.085547500 SOL < 0.090050001 SOL
      Shortfall to deposit: 0.00611722 SOL
   ✗ Total balance: 0.088000000 SOL < 0.091664721 SOL (needs: 0.00366472 SOL)

💰 Will deposit shortfall: 0.00366472 SOL
Payer balance: 5.432000000 SOL
Creating deposit transaction:
  From: <payer_wallet_pubkey>
  To: <deposit_pda_address>
  Validator Identity: phz1CRbEsCtFCh2Ro5tjyu588VU1WPMwW9BJS9yFNn2
  Amount: 0.00366472 SOL
Sending deposit transaction...
✅ Transaction successful for phz1CRbEsCtFCh2Ro5tjyu588VU1WPMwW9BJS9yFNn2
Transaction hash: 5xyz...

📊 Summary:
  ✅ Successful deposits: 1
  ❌ Failed deposits: 0
  📈 Total processed: 1

✨ All deposits completed successfully!
```

## Error Handling

The service handles various error cases:
- **Epoch validation**: Only processes payments for epochs >= 859 and only for the immediately previous epoch
- **Dual-check duplicate prevention**: 
  - Verifies sufficient SOL was deposited during current epoch
  - Ensures total balance meets minimum requirement
- **Epoch-aware deposits**: Only counts deposits made during the current epoch (handles DoubleZero withdrawals)
- **Charitable donations**: Accepts any SOL transferred to deposit address, regardless of source
- **VX API epoch matching**: Explicitly searches VX API response for the specific epoch needed (doesn't rely on array order)
- **Missing epoch data**: Skips if VX API doesn't return data for the required epoch (data not ready yet)
- **No income data**: Skips deposit if VX API returns no data
- **Zero fees**: Skips deposit if calculated fee is 0
- **Insufficient balance**: Skips deposit if payer wallet balance is too low
- **Transaction failures**: Retries transactions with exponential backoff
- **API failures**: Gracefully handles API timeouts and errors

## Security Notes

- Private keys are stored in `config.json` - ensure proper file permissions (`chmod 600 config.json`)
- The service only needs sufficient SOL to cover deposits + transaction fees
- Each validator wallet is separate and independently processed
- Deposit accounts are deterministic PDAs, no manual configuration needed
- **Safe to run multiple times**: The service checks deposit PDA balance before paying, preventing over-payment
- **Idempotent by design**: Running the service multiple times in the same epoch is safe
- **Simple balance check**: No transaction parsing or memo dependencies
- **Flexible**: Accepts any payment source (even charitable donations count toward the balance)

## Monitoring

### Service Status

Monitor the service using:
```bash
# Service status
sudo systemctl status dz-payment.service

# Recent logs
journalctl -u dz-payment.service -n 100

# Follow logs in real-time
journalctl -u dz-payment.service -f

# Check timer schedule
systemctl list-timers dz-payment.timer
```

### Checking Payment Status

You can check the deposit balance and payment status:

**Using the Included Query Tool:**

The service includes a simple balance-checking utility.

**Important**: Provide the **validator identity key** (not the payer wallet address).

```bash
# Check payment status for current payable epoch
yarn query phz1CRbEsCtFCh2Ro5tjyu588VU1WPMwW9BJS9yFNn2
```

The query tool:
- Derives the deposit PDA from the validator identity key
- Analyzes all deposits made during the current epoch (last ~100 transactions)
- Fetches expected payment from VX API for the current payable epoch
- Checks both:
  - Deposits this epoch >= expected payment
  - Total balance >= expected payment + rent minimum + 1 epoch
- Shows detailed breakdown of why payment is/isn't needed
- Provides direct link to Solana Explorer

**Via Solana Explorer:**
1. Go to https://explorer.solana.com/
2. Search for your validator's deposit PDA (shown in query tool output)
3. View the balance and transaction history
4. All SOL transfers to this address count toward the payment

**Via RPC (using Solana CLI):**
```bash
# Check deposit PDA balance
solana balance <deposit_pda_address>

# Get transaction history for the deposit PDA
solana transaction-history <deposit_pda_address>
```

**Example Output (Payment Sufficient):**
```
🔍 Checking DoubleZero payment status
Validator: phz1CRbEsCtFCh2Ro5tjyu588VU1WPMwW9BJS9yFNn2
Deposit PDA: C4gYwcwF7wuPjfKQKwsUnFCQMJo2MxAaELc4LD2L2KJ7
Current epoch: 861
Payable epoch: 860 (payment due during current epoch)

Fetching expected payment for epoch 860...
Expected payment (5% of fees): 0.090050001 SOL

Analyzing deposits during current epoch (epoch 861)...

Deposits during current epoch: 0.090050001 SOL

Current deposit PDA balance: 0.095000001 SOL
Required balance (payment + rent + 1 epoch): 0.091664721 SOL

✅ PAYMENT SUFFICIENT FOR EPOCH 860
   ✓ Deposited this epoch: 0.090050001 SOL >= 0.090050001 SOL
   ✓ Total balance: 0.095000001 SOL >= 0.091664721 SOL

📊 View full history: https://explorer.solana.com/address/C4gYwcwF7wuPjfKQKwsUnFCQMJo2MxAaELc4LD2L2KJ7
```

**Example Output (Payment Needed):**
```
🔍 Checking DoubleZero payment status
Validator: phz1CRbEsCtFCh2Ro5tjyu588VU1WPMwW9BJS9yFNn2
Deposit PDA: C4gYwcwF7wuPjfKQKwsUnFCQMJo2MxAaELc4LD2L2KJ7
Current epoch: 861
Payable epoch: 860 (payment due during current epoch)

Fetching expected payment for epoch 860...
Expected payment (5% of fees): 0.090050001 SOL

Analyzing deposits during current epoch (epoch 861)...

Deposits during current epoch: 0.000000000 SOL

Current deposit PDA balance: 0.001614721 SOL
Required balance (payment + rent + 1 epoch): 0.091664721 SOL

❌ PAYMENT NEEDED FOR EPOCH 860
   ✗ Deposited this epoch: 0.000000000 SOL < 0.090050001 SOL
      Shortfall: 0.090050001 SOL
   ✗ Total balance: 0.001614720 SOL < 0.091664721 SOL
      Shortfall: 0.090050001 SOL

📊 View full history: https://explorer.solana.com/address/C4gYwcwF7wuPjfKQKwsUnFCQMJo2MxAaELc4LD2L2KJ7
```

**Before Payments Started (during epoch 859):**
```
🔍 Checking DoubleZero payment status
Validator: phz1CRbEsCtFCh2Ro5tjyu588VU1WPMwW9BJS9yFNn2
Deposit PDA: C4gYwcwF7wuPjfKQKwsUnFCQMJo2MxAaELc4LD2L2KJ7
Current epoch: 859

⏰ Current payable epoch: 858
   First payable epoch: 859
   
   DoubleZero payments have not started yet.
   First payment for epoch 859 will be due in epoch 860
```

## Troubleshooting

### Service won't start
- Check file permissions on config.json
- Verify RPC URL is accessible
- Ensure tsx is installed and path is correct in service file

### No deposits being made
- Verify current epoch is >= 859 (first payable epoch is 859)
- Check that VX API is returning data for the correct epoch (current - 1)
- Verify VX API is returning data for your identity key
- Ensure payer wallet has sufficient balance
- Run query tool to check if deposit PDA already has sufficient balance
- Check logs for "Deposit address already has sufficient balance" message - payment may already be covered

### Transaction failures
- Verify RPC endpoint is healthy
- Check network connectivity
- Review logs for specific error messages

## Development

Build TypeScript:
```bash
yarn build
```

Run in development mode:
```bash
yarn dev
```

## License

ISC

