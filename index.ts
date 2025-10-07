import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  Signer,
  SystemProgram,
  TransactionInstruction,
} from "@solana/web3.js";
import { sendTransactionWithRetry } from "./transaction";
import { z } from "zod";
import * as fs from "fs";
import * as path from "path";

const FIRST_PAYABLE_EPOCH = 859; // First epoch eligible for DoubleZero payments
const DOUBLEZERO_REV_ADDRESS = "dzrevZC94tBLwuHw1dyynZxaXTWyp7yocsinyEVPtt4";
const DOUBLEZERO_FEE_PERCENTAGE = 0.05; // 5% fee
const VX_API_URL = "https://api.vx.tools/epochs/income";
const RENT_EXEMPT_MINIMUM = 0.00161472; // SOL needed to keep deposit account rent-exempt
const SAFETY_BUFFER = RENT_EXEMPT_MINIMUM + 0.000000001; // Keep rent minimum and 1 lamport as buffer

// Configuration schema
const zKeyPair = z.object({
  identityKey: z.string(),
  voteKey: z.string(),
  privateKey: z.array(z.number()).length(64), // Uint8Array as number array
});

const zConfig = z.object({
  rpcUrl: z.string().url(),
  keyPairs: z.array(zKeyPair).min(1),
  logLevel: z.enum(["info", "warn", "error", "debug"]).default("info"),
});

type Config = z.infer<typeof zConfig>;
type KeyPair = z.infer<typeof zKeyPair>;

// Load configuration from file
const loadConfig = (): Config => {
  const configPath = process.env.CONFIG_PATH || path.join(__dirname, "config.json");
  
  if (!fs.existsSync(configPath)) {
    throw new Error(`Configuration file not found at: ${configPath}`);
  }

  try {
    const configData = fs.readFileSync(configPath, "utf8");
    const parsedConfig = JSON.parse(configData);
    return zConfig.parse(parsedConfig);
  } catch (error) {
    throw new Error(`Failed to load or parse configuration: ${error}`);
  }
};

const config = loadConfig();

// VX API Types
interface VXEpochIncome {
  epoch: number;
  totalIncome: {
    baseFees: string;
    priorityFees: string;
  };
}

/**
 * Fetch validator income data from VX API for the payable epoch
 * Only fetches data for the immediately previous epoch (current - 1)
 * Validates epoch is >= FIRST_PAYABLE_EPOCH
 */
const fetchPreviousEpochIncome = async (
  identityKey: string,
  connection: Connection
): Promise<{ epoch: number; totalFeesLamports: bigint } | null> => {
  try {
    const epochInfo = await connection.getEpochInfo();
    const currentEpoch = epochInfo.epoch;
    const payableEpoch = currentEpoch - 1; // We can only pay for the previous epoch

    console.log(`Current epoch: ${currentEpoch}, Payable epoch: ${payableEpoch}`);

    // Validate epoch is eligible for payment
    if (payableEpoch < FIRST_PAYABLE_EPOCH) {
      console.log(`⏰ Payable epoch ${payableEpoch} is before first payable epoch ${FIRST_PAYABLE_EPOCH}`);
      console.log(`   First payment for epoch ${FIRST_PAYABLE_EPOCH} will be due in epoch ${FIRST_PAYABLE_EPOCH + 1}`);
      console.log(`   Skipping payment for now...`);
      return null;
    }

    console.log(`Fetching income data for epoch ${payableEpoch} for identity ${identityKey}`);

    const response = await fetch(VX_API_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Accept": "application/json, text/plain, */*",
      },
      body: JSON.stringify({
        identity: identityKey,
        limit: 1, // Only fetch the most recent completed epoch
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

    // Find the epoch data that matches our payable epoch
    const epochData = data.find(item => item.epoch === payableEpoch);
    
    if (!epochData) {
      console.warn(`VX API did not return data for payable epoch ${payableEpoch}`);
      console.warn(`This might mean the data isn't available yet. Skipping...`);
      return null;
    }
    
    if (!epochData.totalIncome) {
      console.error(`No totalIncome data in response for epoch ${epochData.epoch}`);
      return null;
    }

    const baseFees = BigInt(epochData.totalIncome.baseFees || 0);
    const priorityFees = BigInt(epochData.totalIncome.priorityFees || 0);
    const totalFeesLamports = baseFees + priorityFees;

    console.log(`Epoch ${epochData.epoch}: Base fees: ${Number(Number(baseFees) / LAMPORTS_PER_SOL).toFixed(9)} SOL, Priority fees: ${Number(Number(priorityFees) / LAMPORTS_PER_SOL).toFixed(9)} SOL`);
    console.log(`Total fees: ${Number(Number(totalFeesLamports) / LAMPORTS_PER_SOL).toFixed(9)} SOL`);

    return {
      epoch: epochData.epoch,
      totalFeesLamports,
    };
  } catch (error) {
    console.error(`Error fetching VX epoch income:`, error);
    return null;
  }
};

const findDepositAddress = (baseKey: PublicKey) => {
  const [key] = PublicKey.findProgramAddressSync(
    [new TextEncoder().encode('solana_validator_deposit'), baseKey.toBytes()],
    new PublicKey(DOUBLEZERO_REV_ADDRESS)
  );
  return key;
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
    console.log(`Checking deposits since slot ${startSlot} (start of current epoch)...`);
    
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
            console.log(`  Found deposit: ${(change / LAMPORTS_PER_SOL).toFixed(9)} SOL (tx: ${sigInfo.signature.substring(0, 8)}...)`);
          }
        }
      } catch (error) {
        // Error fetching transaction, continue to next
        continue;
      }
    }
    
    console.log(`Total deposited this epoch: ${(Number(totalDeposited) / LAMPORTS_PER_SOL).toFixed(9)} SOL (${transactionsInEpoch} transaction(s))`);
    return totalDeposited;
  } catch (error) {
    console.error(`Error calculating deposits this epoch:`, error);
    return BigInt(0);
  }
};

/**
 * Check payment status and calculate shortfall if needed
 * Returns null if payment is sufficient, or the shortfall amount if payment is needed
 */
const calculatePaymentShortfall = async (
  depositAddress: PublicKey,
  expectedPaymentLamports: bigint,
  connection: Connection
): Promise<bigint | null> => {
  try {
    console.log(`\nChecking payment status for current epoch...`);
    
    // Get total deposited during current epoch
    const depositedThisEpoch = await getDepositsThisEpoch(depositAddress, connection);
    
    // Get current balance of the deposit address
    const balance = await connection.getBalance(depositAddress);
    const balanceSol = balance / LAMPORTS_PER_SOL;
    const expectedSol = Number(expectedPaymentLamports) / LAMPORTS_PER_SOL;
    const depositedThisEpochSol = Number(depositedThisEpoch) / LAMPORTS_PER_SOL;
    
    console.log(`\nDeposit address current balance: ${balanceSol.toFixed(9)} SOL`);
    console.log(`Expected payment for epoch: ${expectedSol.toFixed(9)} SOL`);
    console.log(`Deposited during current epoch: ${depositedThisEpochSol.toFixed(9)} SOL`);
    
    // Calculate minimum required balance (expected payment + rent + 1 lamport)
    const requiredBalanceLamports = Number(expectedPaymentLamports) + (SAFETY_BUFFER * LAMPORTS_PER_SOL);
    const requiredSol = requiredBalanceLamports / LAMPORTS_PER_SOL;
    
    console.log(`Minimum required balance: ${requiredSol.toFixed(9)} SOL (payment + rent + 1 lamport)`);
    
    // Check both conditions
    const depositedEnoughThisEpoch = depositedThisEpoch >= expectedPaymentLamports;
    const hasMinimumBalance = balance >= requiredBalanceLamports;
    
    if (depositedEnoughThisEpoch && hasMinimumBalance) {
      console.log(`✅ Payment sufficient:`);
      console.log(`   ✓ Deposited this epoch: ${depositedThisEpochSol.toFixed(9)} SOL >= ${expectedSol.toFixed(9)} SOL`);
      console.log(`   ✓ Total balance: ${balanceSol.toFixed(9)} SOL >= ${requiredSol.toFixed(9)} SOL`);
      return null; // No payment needed
    }
    
    // Calculate shortfall - only deposit what's needed to reach expected payment
    // If 0.095 SOL already deposited and 0.100 SOL expected, deposit only 0.005 SOL
    const depositShortfall = expectedPaymentLamports - depositedThisEpoch;
    const shortfallSol = Number(depositShortfall) / LAMPORTS_PER_SOL;
    
    console.log(`❌ Payment needed:`);
    if (!depositedEnoughThisEpoch) {
      console.log(`   ✗ Deposited this epoch: ${depositedThisEpochSol.toFixed(9)} SOL < ${expectedSol.toFixed(9)} SOL`);
      console.log(`      Shortfall to deposit: ${shortfallSol.toFixed(9)} SOL`);
    }
    if (!hasMinimumBalance) {
      const balanceShortfall = (requiredBalanceLamports - balance) / LAMPORTS_PER_SOL;
      console.log(`   ✗ Total balance: ${balanceSol.toFixed(9)} SOL < ${requiredSol.toFixed(9)} SOL (needs: ${balanceShortfall.toFixed(9)} SOL)`);
    }
    
    // Return only the shortfall amount (not the full expected payment)
    // This allows for partial payments from multiple sources
    return depositShortfall > BigInt(0) ? depositShortfall : BigInt(0);
  } catch (error) {
    console.error(`Error checking payment status:`, error);
    // On error, return full amount to ensure payment (fail-safe approach)
    return expectedPaymentLamports;
  }
};

/**
 * Create a deposit SOL transaction to DoubleZero deposit address
 * The deposit address is derived from the validator's identity key
 */
const createDepositTransaction = async (
  payer: Keypair,
  validatorIdentityKey: PublicKey,
  depositAmountLamports: bigint
): Promise<{ instructions: TransactionInstruction[]; signers: Signer[] }> => {
  const depositAddress = findDepositAddress(validatorIdentityKey);
  const amountSol = Number(depositAmountLamports) / LAMPORTS_PER_SOL;
  
  console.log(`Creating deposit transaction:`);
  console.log(`  From: ${payer.publicKey.toBase58()}`);
  console.log(`  To: ${depositAddress.toBase58()}`);
  console.log(`  Validator Identity: ${validatorIdentityKey.toBase58()}`);
  console.log(`  Amount: ${amountSol.toFixed(9)} SOL`);

  // Create transfer instruction
  const transferInstruction = SystemProgram.transfer({
    fromPubkey: payer.publicKey,
    toPubkey: depositAddress,
    lamports: Number(depositAmountLamports),
  });

  return {
    instructions: [transferInstruction],
    signers: [],
  };
};

const processKeyPair = async (keyPair: KeyPair, connection: Connection): Promise<string | null> => {
  try {
    const payer = Keypair.fromSecretKey(Uint8Array.from(keyPair.privateKey));
    const identityKey = keyPair.identityKey;
    const identityPubkey = new PublicKey(identityKey);
    const voteKey = keyPair.voteKey;
    
    console.log(`\n=== Processing validator: ${identityKey} ===`);
    console.log(`Vote key: ${voteKey}`);
    
    // Fetch previous epoch's income data
    const incomeData = await fetchPreviousEpochIncome(identityKey, connection);
    
    if (!incomeData) {
      console.log(`No income data available for ${identityKey}, skipping...`);
      return null;
    }
    
    // Calculate 5% DoubleZero fee, add 1 lamport
    const feeAmountLamports = BigInt(
      Math.floor(Number(incomeData.totalFeesLamports) * DOUBLEZERO_FEE_PERCENTAGE)
    ) + BigInt(1);
    
    if (feeAmountLamports === BigInt(0)) {
      console.log(`Calculated fee is 0 for ${identityKey}, skipping...`);
      return null;
    }
    
    console.log(`DoubleZero fee (${DOUBLEZERO_FEE_PERCENTAGE * 100}%): ${(Number(feeAmountLamports) / LAMPORTS_PER_SOL).toFixed(9)} SOL`);
    
    // Check if deposit address already has sufficient balance and calculate shortfall if needed
    const depositAddress = findDepositAddress(identityPubkey);
    const shortfall = await calculatePaymentShortfall(depositAddress, feeAmountLamports, connection);
    
    if (shortfall === null) {
      console.log(`⚠️  Deposit address already has sufficient balance for epoch ${incomeData.epoch}, skipping payment...`);
      return null;
    }
    
    if (shortfall === BigInt(0)) {
      console.log(`⚠️  No shortfall to deposit, skipping payment...`);
      return null;
    }
    
    const shortfallSol = Number(shortfall) / LAMPORTS_PER_SOL;
    console.log(`\n💰 Will deposit shortfall: ${shortfallSol.toFixed(9)} SOL`);
    
    // Check if payer has enough balance for the shortfall
    const balance = await connection.getBalance(payer.publicKey);
    const requiredBalance = Number(shortfall) + (0.01 * LAMPORTS_PER_SOL); // Add buffer for transaction fees
    
    if (balance < requiredBalance) {
      console.error(
        `Insufficient balance: ${(balance / LAMPORTS_PER_SOL).toFixed(9)} SOL, ` +
        `required: ${(requiredBalance / LAMPORTS_PER_SOL).toFixed(9)} SOL (including tx fee buffer)`
      );
      return null;
    }
    
    console.log(`Payer balance: ${(balance / LAMPORTS_PER_SOL).toFixed(9)} SOL`);
    
    // Create deposit transaction using the validator's identity key with the shortfall amount
    const tx = await createDepositTransaction(
      payer, 
      identityPubkey, 
      shortfall
    );
    
    // Send transaction
    console.log(`Sending deposit transaction...`);
    const hash = await sendTransactionWithRetry(
      connection,
      tx.instructions,
      [...tx.signers, payer],
      payer,
      [],
    );

    console.log(`✅ Transaction successful for ${identityKey}`);
    console.log(`Transaction hash: ${hash}`);
    return hash || null;
  } catch (error) {
    console.error(`❌ Error processing validator ${keyPair.identityKey}:`, error);
    return null;
  }
};

const depositDoubleZeroFees = async () => {
  const connection = new Connection(config.rpcUrl);
  
  console.log(`\n🚀 Starting DoubleZero Optimistic Payment Service`);
  console.log(`Processing ${config.keyPairs.length} validator(s)\n`);
  
  const results = await Promise.allSettled(
    config.keyPairs.map((keyPair: any) => processKeyPair(keyPair, connection))
  );

  const successful = results.filter((result: PromiseSettledResult<string | null>) => 
    result.status === 'fulfilled' && result.value !== null
  ).length;
  
  const failed = results.length - successful;
  
  console.log(`\n📊 Summary:`);
  console.log(`  ✅ Successful deposits: ${successful}`);
  console.log(`  ❌ Failed deposits: ${failed}`);
  console.log(`  📈 Total processed: ${results.length}`);
  
  if (failed > 0) {
    console.warn(`⚠️  Some deposits failed. Check logs above for details.`);
    process.exit(1);
  } else {
    console.log(`\n✨ All deposits completed successfully!`);
  }
};

// Run the main function
depositDoubleZeroFees().catch(error => {
  console.error('💥 Fatal error:', error);
  process.exit(1);
});
