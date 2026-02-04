require("dotenv").config();
const express = require("express");
const cors = require("cors");
const { ethers } = require("ethers");

const app = express();
const PORT = process.env.PORT || 3011;

app.use(cors());
app.use(express.json());

// CCTP Contract Addresses (Circle Official)
const CCTP_CONTRACTS = {
  ethereum: {
    tokenMessenger: "0xBd3fa81B58Ba92a82136038B25aDec7066af3155",
    messageTransmitter: "0x0a992d191DEeC32aFe36203Ad87D7d289a738F81",
    usdc: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
    domain: 0
  },
  avalanche: {
    tokenMessenger: "0x6B25532e1060CE10cc3B0A99e5683b91BFDe6982",
    messageTransmitter: "0x8186359aF5F57FbB40c6b14A588d2A59C0C29880",
    usdc: "0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E",
    domain: 1
  },
  arbitrum: {
    tokenMessenger: "0x19330d10D9Cc8751218eaf51E8885D058642E08A",
    messageTransmitter: "0xC30362313FBBA5cf9163F0bb16a0e01f01A896ca",
    usdc: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831",
    domain: 3
  },
  base: {
    tokenMessenger: "0x1682Ae6375C4E4A97e4B583BC394c861A46D8962",
    messageTransmitter: "0xAD09780d193884d503182aD4588450C416D6F9D4",
    usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    domain: 6
  },
  polygon: {
    tokenMessenger: "0x9daF8c91AEFAE50b9c0E69629D3F6Ca40cA3B3FE",
    messageTransmitter: "0xF3be9355363857F3e001be68856A2f96b4C39Ba9",
    usdc: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359",
    domain: 7
  }
};

// Health check
app.get("/api/health", (req, res) => {
  res.json({ 
    status: "ok", 
    skill: "CCTP-Bridge",
    version: "1.0.0",
    description: "Cross-Chain USDC transfers via Circle CCTP"
  });
});

// Get supported chains
app.get("/api/chains", (req, res) => {
  const chains = Object.entries(CCTP_CONTRACTS).map(([name, data]) => ({
    name,
    domain: data.domain,
    usdc: data.usdc,
    tokenMessenger: data.tokenMessenger
  }));
  res.json({ chains, count: chains.length });
});

// Get bridge quote
app.post("/api/quote", async (req, res) => {
  try {
    const { fromChain, toChain, amount } = req.body;

    if (!fromChain || !toChain || !amount) {
      return res.status(400).json({ error: "fromChain, toChain, and amount required" });
    }

    const from = CCTP_CONTRACTS[fromChain];
    const to = CCTP_CONTRACTS[toChain];

    if (!from || !to) {
      return res.status(400).json({ error: "Unsupported chain" });
    }

    // CCTP has no fees for the transfer itself
    // Only gas costs on source and destination chains
    res.json({
      fromChain,
      toChain,
      amount,
      amountReceived: amount, // 1:1 transfer, no slippage
      fee: "0", // CCTP is feeless
      estimatedTime: "15-20 minutes",
      steps: [
        "1. Approve USDC to TokenMessenger",
        "2. Call depositForBurn on source chain",
        "3. Wait for attestation (~15 min)",
        "4. Call receiveMessage on destination chain"
      ],
      contracts: {
        source: {
          tokenMessenger: from.tokenMessenger,
          usdc: from.usdc,
          domain: from.domain
        },
        destination: {
          messageTransmitter: to.messageTransmitter,
          domain: to.domain
        }
      }
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Generate bridge transaction data
app.post("/api/bridge", async (req, res) => {
  try {
    const { fromChain, toChain, amount, recipient } = req.body;

    if (!fromChain || !toChain || !amount || !recipient) {
      return res.status(400).json({ 
        error: "fromChain, toChain, amount, and recipient required" 
      });
    }

    const from = CCTP_CONTRACTS[fromChain];
    const to = CCTP_CONTRACTS[toChain];

    if (!from || !to) {
      return res.status(400).json({ error: "Unsupported chain" });
    }

    // Convert amount to USDC decimals (6)
    const amountInWei = ethers.parseUnits(amount.toString(), 6);
    
    // Encode recipient address for destination domain
    const recipientBytes32 = ethers.zeroPadValue(recipient, 32);

    // TokenMessenger ABI for depositForBurn
    const tokenMessengerAbi = [
      "function depositForBurn(uint256 amount, uint32 destinationDomain, bytes32 mintRecipient, address burnToken) returns (uint64 nonce)"
    ];

    const iface = new ethers.Interface(tokenMessengerAbi);
    const calldata = iface.encodeFunctionData("depositForBurn", [
      amountInWei,
      to.domain,
      recipientBytes32,
      from.usdc
    ]);

    res.json({
      status: "ready",
      transactions: [
        {
          step: 1,
          description: "Approve USDC",
          to: from.usdc,
          data: new ethers.Interface(["function approve(address,uint256)"]).encodeFunctionData("approve", [from.tokenMessenger, amountInWei])
        },
        {
          step: 2,
          description: "Deposit for burn (initiate bridge)",
          to: from.tokenMessenger,
          data: calldata
        }
      ],
      nextSteps: "After tx confirms, wait ~15 min for attestation, then claim on destination chain",
      attestationApi: "https://iris-api.circle.com/attestations/"
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Check attestation status
app.get("/api/attestation/:messageHash", async (req, res) => {
  try {
    const { messageHash } = req.params;
    
    // Query Circle attestation API
    const response = await fetch(
      `https://iris-api.circle.com/attestations/${messageHash}`
    );
    
    if (response.ok) {
      const data = await response.json();
      res.json({
        messageHash,
        status: data.status,
        attestation: data.attestation,
        ready: data.status === "complete"
      });
    } else {
      res.json({
        messageHash,
        status: "pending",
        message: "Attestation not yet available. Wait ~15 minutes."
      });
    }
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.listen(PORT, () => {
  console.log(`CCTP-Bridge running on http://localhost:${PORT}`);
});
