/**
 * Utility script to check DoubleZero payment status by querying deposit PDA balance
 * 
 * Checks if the deposit PDA has sufficient balance for the current payable epoch.
 * Uses balance-based checking rather than transaction parsing.
 * 
 * Usage:
 *   tsx query-payments.ts <validator_identity_key>
 */

import { Connection, LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import * as fs from "fs";
import * as path from "path";

const FIRST_PAYABLE_EPOCH = 859; // First epoch eligible for DoubleZero payments
const DOUBLEZERO_REV_ADDRESS = "dzrevZC94tBLwuHw1dyynZxaXTWyp7yocsinyEVPtt4";
const DOUBLEZERO_FEE_PERCENTAGE = 0.05; // 5% fee
const VX_API_URL = "https://api.vx.tools/epochs/income";
const RENT_EXEMPT_MINIMUM = 0.00161472; // SOL needed to keep deposit account rent-exempt
const SAFETY_BUFFER = RENT_EXEMPT_MINIMUM + 0.000000001; // Keep rent minimum and 1 lamport as buffer

/**
 * Find the DoubleZero deposit address for a validator identity key
 */
const findDepositAddress = (baseKey: PublicKey): PublicKey => {
  const [key] = PublicKey.findProgramAddressSync(
    [new TextEncoder().encode('solana_validator_deposit'), baseKey.toBytes()],
    new PublicKey(DOUBLEZERO_REV_ADDRESS)
  );
  return key;
};

// VX API Types
interface VXEpochIncome {
  epoch: number;
  totalIncome: {
    baseFees: string;
    priorityFees: string;
  };
}

/**
 * Fetch expected payment for a specific epoch from VX API
 */
const fetchExpectedPayment = async (
  identityKey: string,
  targetEpoch: number
): Promise<bigint | null> => {
  try {
    const response = await fetch(VX_API_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Accept": "application/json, text/plain, */*",
      },
      body: JSON.stringify({
        identity: identityKey,
        limit: 1, // Fetch recent epochs to find our target
      }),
    });

    if (!response.ok) {
      console.error(`VX API request failed: ${response.status} ${response.statusText}`);
      return null;
    }

    const data = await response.json() as VXEpochIncome[];
    
    if (!Array.isArray(data) || data.length === 0) {
      console.error(`No income data returned from VX API`);
      return null;
    }

    // Find the epoch data that matches our target epoch
    const epochData = data.find(item => item.epoch === targetEpoch);
    
    if (!epochData || !epochData.totalIncome) {
      return null;
    }

    const baseFees = BigInt(epochData.totalIncome.baseFees || 0);
    const priorityFees = BigInt(epochData.totalIncome.priorityFees || 0);
    const totalFeesLamports = baseFees + priorityFees;
    const feeAmountLamports = BigInt(
      Math.floor(Number(totalFeesLamports) * DOUBLEZERO_FEE_PERCENTAGE)
    ) + BigInt(1);

    return feeAmountLamports;
  } catch (error) {
    console.error(`Error fetching VX epoch income:`, error);
    return null;
  }
};

/**
 * Get the slot range for the current epoch
 */
const getCurrentEpochSlotRange = async (connection: Connection): Promise<{ startSlot: number; currentSlot: number }> => {
  const epochInfo = await connection.getEpochInfo();
  const currentSlot = epochInfo.absoluteSlot;
  const startSlot = currentSlot - epochInfo.slotIndex;
  return { startSlot, currentSlot };
};

/**
 * Calculate total SOL deposited to the deposit address during the current epoch
 */
const getDepositsThisEpoch = async (
  depositAddress: PublicKey,
  connection: Connection
): Promise<bigint> => {
  try {
    const { startSlot } = await getCurrentEpochSlotRange(connection);
    
    // Get transactions on the deposit PDA
    const signatures = await connection.getSignaturesForAddress(depositAddress, { limit: 100 });
    
    let totalDeposited = BigInt(0);
    let transactionsInEpoch = 0;
    
    for (const sigInfo of signatures) {
      // Stop if we've gone past the start of the current epoch
      if (sigInfo.slot < startSlot) {
        break;
      }
      
      try {
        const tx = await connection.getTransaction(sigInfo.signature, {
          maxSupportedTransactionVersion: 0,
        });
        
        if (!tx || !tx.meta) continue;
        
        // Check post balances vs pre balances for the deposit address
        const accountIndex = tx.transaction.message.staticAccountKeys.findIndex(
          key => key.equals(depositAddress)
        );
        
        if (accountIndex !== -1) {
          const preBalance = tx.meta.preBalances[accountIndex];
          const postBalance = tx.meta.postBalances[accountIndex];
          const change = postBalance - preBalance;
          
          if (change > 0) {
            totalDeposited += BigInt(change);
            transactionsInEpoch++;
          }
        }
      } catch (error) {
        // Error fetching transaction, continue to next
        continue;
      }
    }
    
    return totalDeposited;
  } catch (error) {
    console.error(`Error calculating deposits this epoch:`, error);
    return BigInt(0);
  }
};

// Load RPC from config
const loadRpcUrl = (): string => {
  try {
    const configPath = process.env.CONFIG_PATH || path.join(__dirname, "config.json");
    const configData = fs.readFileSync(configPath, "utf8");
    const config = JSON.parse(configData);
    return config.rpcUrl;
  } catch (error) {
    console.error("Failed to load config, using default RPC");
    return "https://api.mainnet-beta.solana.com";
  }
};

const parseArgs = () => {
  const args = process.argv.slice(2);
  
  if (args.length === 0 || args[0] === "--help") {
    console.log(`
Usage: tsx query-payments.ts <validator_identity_key>

Checks the deposit PDA balance and payment status for the current payable epoch.

Examples:
  tsx query-payments.ts phz1CRbEsCtFCh2Ro5tjyu588VU1WPMwW9BJS9yFNn2

Note: Provide the validator IDENTITY key.
      The tool will check the deposit PDA balance for this validator.
    `);
    process.exit(0);
  }

  const validatorIdentityKey = args[0];

  return { validatorIdentityKey };
};

const checkPaymentStatus = async (
  validatorIdentityKey: string
): Promise<void> => {
  const rpcUrl = loadRpcUrl();
  const connection = new Connection(rpcUrl);
  
  // Derive the deposit address from the validator identity key
  const identityPubkey = new PublicKey(validatorIdentityKey);
  const depositAddress = findDepositAddress(identityPubkey);

  // Get current epoch info
  const epochInfo = await connection.getEpochInfo();
  const currentEpoch = epochInfo.epoch;
  const payableEpoch = currentEpoch - 1;

  console.log(`\n🔍 Checking DoubleZero payment status`);
  console.log(`Validator: ${validatorIdentityKey}`);
  console.log(`Deposit PDA: ${depositAddress.toBase58()}`);
  console.log(`Current epoch: ${currentEpoch}`);
  
  // Check if we're before the first payment is due
  if (payableEpoch < FIRST_PAYABLE_EPOCH) {
    console.log(`\n⏰ Current payable epoch: ${payableEpoch}`);
    console.log(`   First payable epoch: ${FIRST_PAYABLE_EPOCH}`);
    console.log(`   \n   DoubleZero payments have not started yet.`);
    console.log(`   First payment for epoch ${FIRST_PAYABLE_EPOCH} will be due in epoch ${FIRST_PAYABLE_EPOCH + 1}\n`);
    return;
  }
  
  console.log(`Payable epoch: ${payableEpoch} (payment due during current epoch)\n`);

  // Fetch expected payment for payable epoch
  console.log(`Fetching expected payment for epoch ${payableEpoch}...`);
  const expectedPaymentLamports = await fetchExpectedPayment(validatorIdentityKey, payableEpoch);

  if (!expectedPaymentLamports) {
    console.log(`❌ Could not fetch expected payment data for epoch ${payableEpoch}`);
    console.log(`   This might mean VX API data is not available yet\n`);
    return;
  }

  const expectedSol = Number(expectedPaymentLamports) / LAMPORTS_PER_SOL;
  console.log(`Expected payment (5% of fees): ${expectedSol.toFixed(9)} SOL\n`);

  // Get deposits made during current epoch
  console.log(`Analyzing deposits during current epoch (epoch ${currentEpoch})...`);
  const depositedThisEpoch = await getDepositsThisEpoch(depositAddress, connection);
  const depositedThisEpochSol = Number(depositedThisEpoch) / LAMPORTS_PER_SOL;
  
  console.log(`\nDeposits during current epoch: ${depositedThisEpochSol.toFixed(9)} SOL\n`);

  // Get current balance of deposit address
  const balance = await connection.getBalance(depositAddress);
  const balanceSol = balance / LAMPORTS_PER_SOL;
  
  console.log(`Current deposit PDA balance: ${balanceSol.toFixed(9)} SOL`);
  
  const requiredBalanceLamports = Number(expectedPaymentLamports) + (SAFETY_BUFFER * LAMPORTS_PER_SOL);
  const requiredSol = requiredBalanceLamports / LAMPORTS_PER_SOL;
  
  console.log(`Required balance (payment + rent + 1 epoch): ${requiredSol.toFixed(9)} SOL\n`);

  // Check both conditions
  const depositedEnoughThisEpoch = depositedThisEpoch >= expectedPaymentLamports;
  const hasMinimumBalance = balance >= requiredBalanceLamports;

  if (depositedEnoughThisEpoch && hasMinimumBalance) {
    console.log(`✅ PAYMENT SUFFICIENT FOR EPOCH ${payableEpoch}`);
    console.log(`   ✓ Deposited this epoch: ${depositedThisEpochSol.toFixed(9)} SOL >= ${expectedSol.toFixed(9)} SOL`);
    console.log(`   ✓ Total balance: ${balanceSol.toFixed(9)} SOL >= ${requiredSol.toFixed(9)} SOL\n`);
  } else {
    console.log(`❌ PAYMENT NEEDED FOR EPOCH ${payableEpoch}`);
    if (!depositedEnoughThisEpoch) {
      const shortfall = (Number(expectedPaymentLamports) - Number(depositedThisEpoch)) / LAMPORTS_PER_SOL;
      console.log(`   ✗ Deposited this epoch: ${depositedThisEpochSol.toFixed(9)} SOL < ${expectedSol.toFixed(9)} SOL`);
      console.log(`      Shortfall: ${shortfall.toFixed(9)} SOL`);
    }
    if (!hasMinimumBalance) {
      const balanceShortfall = (requiredBalanceLamports - balance) / LAMPORTS_PER_SOL;
      console.log(`   ✗ Total balance: ${balanceSol.toFixed(9)} SOL < ${requiredSol.toFixed(9)} SOL`);
      console.log(`      Shortfall: ${balanceShortfall.toFixed(9)} SOL`);
    }
    console.log();
  }

  // Show transaction history link
  console.log(`📊 View full history: https://explorer.solana.com/address/${depositAddress.toBase58()}\n`);
};

// Main execution
const main = async () => {
  try {
    const { validatorIdentityKey } = parseArgs();
    await checkPaymentStatus(validatorIdentityKey);
  } catch (error) {
    console.error("\n❌ Error:", error);
    process.exit(1);
  }
};

main();

