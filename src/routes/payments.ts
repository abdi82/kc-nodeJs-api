// node-api/src/routes/payments.ts
import { Router } from 'express';
import { requireJwt } from '../middleware/auth';
import { pool } from '../db/pool';
import Stripe from 'stripe';

const router = Router();

// Initialize Stripe
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY || '', {
  apiVersion: '2025-08-27.basil',
});

// Helper function to get user ID from JWT
function getUserId(req: any) {
  return req.user?.id || req.user?.sub;
}

// Check Stripe plan configuration
router.get('/check-plan-config', requireJwt, async (req: any, res) => {
  try {
    if (!process.env.STRIPE_PLAN_ID) {
      return res.status(400).json({
        success: false,
        message: 'STRIPE_PLAN_ID not configured'
      });
    }

    const price = await stripe.prices.retrieve(process.env.STRIPE_PLAN_ID);
    
    res.json({
      success: true,
      plan: {
        id: price.id,
        unit_amount: price.unit_amount,
        amount: price.unit_amount ? price.unit_amount / 100 : 3.00,
        expected_amount: 3.00,
        currency: price.currency,
        recurring: price.recurring,
        active: price.active,
        is_correctly_configured: price.unit_amount === 300 // $3.00 = 300 cents
      }
    });
  } catch (error: any) {
    console.error('Plan check failed:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to retrieve plan configuration',
      error: error.message
    });
  }
});

// Create Setup Intent for payment method collection
router.post('/create-setup-intent', requireJwt, async (req: any, res) => {
  try {
    const userId = getUserId(req);
    
    // Check if user already has a subscription
    const [existingSubscription] = await pool.query(
      'SELECT * FROM subscriptions WHERE user_id = ?',
      [userId]
    ) as any[];

    let stripeCustomerId: string;

    if (existingSubscription && existingSubscription.length > 0) {
      // Use existing customer ID
      stripeCustomerId = existingSubscription[0].customer;
    } else {
      // Get user details
      const [users] = await pool.query(
        'SELECT email, full_name FROM users WHERE id = ?',
        [userId]
      ) as any[];

      if (!users || users.length === 0) {
        return res.status(404).json({ error: 'User not found' });
      }

      const user = users[0] as any;

      // Create new Stripe customer
      const customer = await stripe.customers.create({
        email: user.email,
        name: user.full_name,
      });

      stripeCustomerId = customer.id;

      // Store customer ID in subscription record
      await pool.execute(
        'INSERT INTO subscriptions (user_id, customer, created_at, updated_at) VALUES (?, ?, NOW(), NOW())',
        [userId, stripeCustomerId]
      );
    }

    // Create setup intent
    const setupIntent = await stripe.setupIntents.create({
      customer: stripeCustomerId,
      automatic_payment_methods: {
        enabled: true,
        allow_redirects: 'never'
      }
    });

    res.json({
      client_secret: setupIntent.client_secret,
      intent: setupIntent.id,
      customer: stripeCustomerId
    });

  } catch (error: any) {
    console.error('Setup intent creation failed:', error);
    res.status(500).json({ error: error.message });
  }
});

// Create Payment Intent for subscription creation
router.post('/create-subscription', requireJwt, async (req: any, res) => {
  try {
    const { intent, customer } = req.body;
    const userId = getUserId(req);

    console.log('Create subscription request:', {
      intent,
      customer,
      userId,
      planId: process.env.STRIPE_PLAN_ID
    });

    if (!intent || !customer) {
      return res.status(400).json({ 
        success: false, 
        message: 'Intent and customer are required' 
      });
    }

    // Retrieve the setup intent
    const setupIntent = await stripe.setupIntents.retrieve(intent);
    const paymentMethodId = setupIntent.payment_method;

    if (!paymentMethodId) {
      return res.status(400).json({ 
        success: false, 
        message: 'Payment method not found' 
      });
    }

    // Attach payment method to customer
    await stripe.paymentMethods.attach(paymentMethodId as string, {
      customer: customer,
    });

    // Set as default payment method
    await stripe.customers.update(customer, {
      invoice_settings: {
        default_payment_method: paymentMethodId as string,
      },
    });

    // Create subscription parameters (no trial period)
    const subscriptionParams: any = {
      customer: customer,
      items: [{ price: process.env.STRIPE_PLAN_ID }],
      payment_behavior: 'default_incomplete',
      payment_settings: { save_default_payment_method: 'on_subscription' },
      expand: ['latest_invoice.payment_intent'],
      default_payment_method: paymentMethodId as string,
    };

    // Create subscription
    const subscription = await stripe.subscriptions.create(subscriptionParams);

    // Handle incomplete subscription - return client secret for frontend confirmation
    if (subscription.status === 'incomplete') {
      const invoice = subscription.latest_invoice as any;
      console.log('Incomplete subscription - invoice:', {
        invoice_id: invoice?.id,
        payment_intent: invoice?.payment_intent?.id,
        client_secret: invoice?.payment_intent?.client_secret,
        amount_due: invoice?.amount_due,
        currency: invoice?.currency
      });
      
      if (invoice && invoice.payment_intent) {
        return res.json({
          success: false,
          requires_payment: true,
          subscription_id: subscription.id,
          client_secret: invoice.payment_intent.client_secret,
          message: 'Payment confirmation required'
        });
      }

      // If no payment intent, try to create one manually
      if (invoice && !invoice.payment_intent) {
        try {
          console.log('Creating manual payment intent for amount:', invoice.amount_due);
          
          // Create a payment intent for the invoice amount
          const paymentIntent = await stripe.paymentIntents.create({
            amount: invoice.amount_due,
            currency: invoice.currency,
            customer: customer,
            payment_method: paymentMethodId as string,
            confirmation_method: 'manual',
            confirm: false,
            metadata: {
              subscription_id: subscription.id,
              invoice_id: invoice.id
            }
          });

          console.log('Payment intent created:', {
            id: paymentIntent.id,
            client_secret: paymentIntent.client_secret,
            status: paymentIntent.status
          });

          return res.json({
            success: false,
            requires_payment: true,
            subscription_id: subscription.id,
            client_secret: paymentIntent.client_secret,
            message: 'Payment confirmation required'
          });
        } catch (error) {
          console.error('Error creating payment intent:', error);
          return res.status(500).json({
            success: false,
            message: 'Failed to create payment intent',
            error: (error as any)?.message
          });
        }
      }

      console.log('Payment could not be completed - no payment intent found', subscription);
      return res.status(400).json({
        success: false,
        message: 'Payment could not be completed - no payment intent found',
        subscription_id: subscription.id
      });
    }

    if (subscription.status === 'active') {
      return await processActiveSubscription(subscription, customer, userId, res);
    } else {
      return res.status(400).json({
        success: false,
        message: 'Subscription could not be activated',
        status: subscription.status
      });
    }
  } catch (error: any) {
    console.log('Subscription creation failed:', error);
    console.error('Subscription creation failed:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to create subscription',
      error: error.message,
    });
  }
});

// Helper function to process active subscription
async function processActiveSubscription(subscription: any, customer: string, userId: string, res: any) {
  try {
    // Get current timestamp as fallback
    const now = new Date();
    const oneMonthFromNow = new Date();
    oneMonthFromNow.setMonth(oneMonthFromNow.getMonth() + 1);

    // Safely get subscription dates with fallbacks
    const startDate = (subscription as any).current_period_start 
      ? new Date((subscription as any).current_period_start * 1000)
      : now;
    
    const endDate = (subscription as any).current_period_end 
      ? new Date((subscription as any).current_period_end * 1000)
      : oneMonthFromNow;

    // Validate dates before converting to ISO string
    const subscriptionStart = isNaN(startDate.getTime()) ? now : startDate;
    const subscriptionEnd = isNaN(endDate.getTime()) ? oneMonthFromNow : endDate;

    // Get price information and calculate amount
    const price = subscription.items.data[0].price;
    const unitAmount = price.unit_amount || 0;
    const planAmount = unitAmount > 0 ? unitAmount / 100 : 3.00; // Fallback to $3.00 if amount is 0
    
    // Debug logging
    console.log('Stripe Plan Debug:', {
      planId: process.env.STRIPE_PLAN_ID,
      priceId: price.id,
      unitAmount: unitAmount,
      calculatedAmount: planAmount,
      currency: price.currency
    });

      // Store subscription data
      const subscriptionData = {
        subscription_id: subscription.id,
        customer: customer,
      plan_id: price.id,
      subscription_start: subscriptionStart.toISOString(),
      subscription_end: subscriptionEnd.toISOString(),
      plan_amount: planAmount,
      currency: price.currency,
      interval: price.recurring?.interval || 'month',
      payment_status: 'Paid',
        type: 'stripe',
      comments: 'Subscription created',
      };

      // Update or create subscription record
      await pool.execute(
        `INSERT INTO subscriptions 
         (user_id, subscription_id, customer, plan_id, subscription_start, subscription_end, 
          plan_amount, currency, \`interval\`, payment_status, type, comments, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW())
         ON DUPLICATE KEY UPDATE
         subscription_id = VALUES(subscription_id),
         customer = VALUES(customer),
         plan_id = VALUES(plan_id),
         subscription_start = VALUES(subscription_start),
         subscription_end = VALUES(subscription_end),
         plan_amount = VALUES(plan_amount),
         currency = VALUES(currency),
         \`interval\` = VALUES(\`interval\`),
         payment_status = VALUES(payment_status),
         type = VALUES(type),
         comments = VALUES(comments),
         updated_at = NOW()`,
        [
          userId, subscriptionData.subscription_id, subscriptionData.customer,
          subscriptionData.plan_id, subscriptionData.subscription_start,
          subscriptionData.subscription_end, subscriptionData.plan_amount,
          subscriptionData.currency, subscriptionData.interval,
          subscriptionData.payment_status, subscriptionData.type, subscriptionData.comments
        ]
      );

    // Update user subscription status
    await pool.execute(
      'UPDATE users SET subscription_status = 1 WHERE id = ?',
      [userId]
    );

    res.json({
      success: true,
      status: subscription.status,
      message: 'Subscription created successfully',
    });
  } catch (error: any) {
    console.error('Error processing active subscription:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to process subscription',
      error: error.message,
    });
  }
}

// Confirm subscription payment after client-side confirmation
router.post('/confirm-subscription', requireJwt, async (req: any, res) => {
  try {
    const { subscription_id } = req.body;
    const userId = getUserId(req);
    console.log('Confirm subscription request:', { subscription_id, userId });

    if (!subscription_id) {
      return res.status(400).json({
        success: false,
        message: 'Subscription ID is required'
      });
    }

    // Retrieve the subscription to check its status
    const subscription = await stripe.subscriptions.retrieve(subscription_id);
    console.log('Subscription confirmation:', subscription);

    if (subscription.status === 'active') {
      // Get customer ID from subscription
      const customer = subscription.customer as string;
      
      // Process the active subscription
      return await processActiveSubscription(subscription, customer, userId, res);
    } else if (subscription.status === 'incomplete') {
      // Subscription exists but payment not confirmed yet
      return res.status(400).json({
        success: false,
        message: 'Payment not confirmed yet. Please confirm payment first.',
        status: subscription.status,
        requires_payment_confirmation: true,
        subscription_id: subscription.id
      });
    } else {
      return res.status(400).json({
        success: false,
        message: 'Subscription is not active',
        status: subscription.status
      });
    }
  } catch (error: any) {
    console.log('Subscription confirmation failed:', error);
    console.error('Subscription confirmation failed:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to confirm subscription',
      error: error.message,
    });
  }
});

// Check user subscription status
router.get('/subscription-status', requireJwt, async (req: any, res) => {
  try {
    const userId = getUserId(req);
    
    // Get user's subscription from database
    const [subscriptions] = await pool.query(
      'SELECT * FROM subscriptions WHERE user_id = ? ORDER BY created_at DESC LIMIT 1',
      [userId]
    ) as any[];

    if (!subscriptions || subscriptions.length === 0) {
      return res.json({
        success: true,
        hasSubscription: false,
        status: 'no_subscription',
        message: 'No active subscription'
      });
    }

    const subscription = subscriptions[0];
    
    // Check if subscription is active in Stripe
    if (subscription.subscription_id && subscription.type === 'stripe') {
      try {
        const stripeSubscription = await stripe.subscriptions.retrieve(subscription.subscription_id);
        
        return res.json({
          success: true,
          hasSubscription: true,
          status: stripeSubscription.status,
          subscription: {
            id: stripeSubscription.id,
            status: stripeSubscription.status,
            current_period_start: new Date((stripeSubscription as any).current_period_start * 1000),
            current_period_end: new Date((stripeSubscription as any).current_period_end * 1000),
            amount: subscription.plan_amount,
            currency: subscription.currency,
            interval: subscription.interval
          },
          message: stripeSubscription.status === 'active' ? 'Subscription is active' : 'Subscription is not active'
        });
      } catch (error) {
        console.error('Error checking Stripe subscription:', error);
      }
    }

    // Return database subscription info
    return res.json({
      success: true,
      hasSubscription: subscription.payment_status === 'Success' || subscription.payment_status === 'Paid',
      status: subscription.payment_status,
      subscription: {
        id: subscription.subscription_id,
        status: subscription.payment_status,
        amount: subscription.plan_amount,
        currency: subscription.currency,
        interval: subscription.interval,
        start_date: subscription.subscription_start,
        end_date: subscription.subscription_end
      },
      message: subscription.payment_status === 'Success' || subscription.payment_status === 'Paid' 
        ? 'Subscription is active' 
        : 'Subscription is not active'
    });

  } catch (error: any) {
    console.error('Error checking subscription status:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to check subscription status',
      error: error.message
    });
  }
});

// Get subscription details
router.get('/subscription-details', requireJwt, async (req: any, res) => {
  try {
    const userId = getUserId(req);
    
    const [subscriptions] = await pool.query(
      'SELECT * FROM subscriptions WHERE user_id = ? ORDER BY created_at DESC LIMIT 1',
      [userId]
    ) as any[];

    if (!subscriptions || subscriptions.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'No subscription found'
      });
    }

    const subscription = subscriptions[0];

      res.json({
      success: true,
      subscription: {
        id: subscription.subscription_id,
        customer: subscription.customer,
        plan_id: subscription.plan_id,
        amount: subscription.plan_amount,
        currency: subscription.currency,
        interval: subscription.interval,
        status: subscription.payment_status,
        start_date: subscription.subscription_start,
        end_date: subscription.subscription_end,
        type: subscription.type,
        comments: subscription.comments
      }
    });

  } catch (error: any) {
    console.error('Error getting subscription details:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to get subscription details',
      error: error.message
    });
  }
});

// Process first payment directly
router.post('/process-first-payment', requireJwt, async (req: any, res) => {
  try {
    const { amount, customer, setup_intent_id, description } = req.body;
    const userId = getUserId(req);
    
    console.log('Processing first payment:', { amount, customer, userId, setup_intent_id });

    // First, retrieve the setup intent to get the payment method
    const setupIntent = await stripe.setupIntents.retrieve(setup_intent_id);
    
    if (setupIntent.status !== 'succeeded') {
      return res.status(400).json({
        success: false,
        message: 'Setup intent not confirmed yet',
        status: setupIntent.status
      });
    }

    // Get the payment method from the setup intent
    const paymentMethodId = setupIntent.payment_method as string;
    
    if (!paymentMethodId) {
      return res.status(400).json({
        success: false,
        message: 'No payment method found in setup intent'
      });
    }

    // Create and confirm a Payment Intent for the first payment
    const paymentIntent = await stripe.paymentIntents.create({
      amount: amount,
      currency: 'usd',
      customer: customer,
      payment_method: paymentMethodId,
      confirm: true,
      description: description,
      automatic_payment_methods: {
        enabled: true,
        allow_redirects: 'never'
      },
      metadata: {
        user_id: userId,
        type: 'first_payment'
      }
    });

    if (paymentIntent.status === 'succeeded') {
      return res.json({
        success: true,
        message: 'First payment processed successfully',
        payment_intent_id: paymentIntent.id
      });
    } else {
      return res.status(400).json({
        success: false,
        message: 'Payment failed',
        status: paymentIntent.status
      });
    }
  } catch (error: any) {
    console.error('First payment processing failed:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to process first payment',
      error: error.message,
    });
  }
});

// Get payment confirmation details for incomplete subscription
router.get('/subscription-payment/:subscription_id', requireJwt, async (req: any, res) => {
  try {
    const { subscription_id } = req.params;
    const userId = getUserId(req);

    // Retrieve the subscription
    const subscription = await stripe.subscriptions.retrieve(subscription_id);
    
    if (subscription.status === 'incomplete') {
      // Get the latest invoice
      const invoice = await stripe.invoices.retrieve(subscription.latest_invoice as string);
      
      if ((invoice as any).payment_intent) {
        return res.json({
          success: true,
          requires_payment: true,
          subscription_id: subscription.id,
          client_secret: (invoice as any).payment_intent.client_secret,
          amount: invoice.amount_due,
          currency: invoice.currency,
          message: 'Payment confirmation required'
        });
      } else {
        return res.status(400).json({
          success: false,
          message: 'No payment intent found for this subscription'
        });
      }
    } else if (subscription.status === 'active') {
      return res.json({
        success: true,
        message: 'Subscription is already active',
        status: subscription.status
      });
    } else {
      return res.status(400).json({
        success: false,
        message: 'Subscription is not in a state that requires payment',
        status: subscription.status
      });
    }

  } catch (error: any) {
    console.error('Error getting subscription payment details:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to get payment details',
      error: error.message
    });
  }
});

// Stripe webhook handler
router.post('/stripe/webhook', async (req: any, res) => {
  const sig = req.headers['stripe-signature'];
  const endpointSecret = process.env.STRIPE_WEBHOOK_SECRET;

  let event;

  try {
    event = stripe.webhooks.constructEvent(req.body, sig, endpointSecret || '');
  } catch (err: any) {
    console.error('Webhook signature verification failed:', err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  try {
    switch (event.type) {
      case 'customer.subscription.created':
        await handleSubscriptionCreated(event.data.object);
        break;
      case 'customer.subscription.updated':
        await handleSubscriptionUpdated(event.data.object);
        break;
      case 'customer.subscription.deleted':
        await handleSubscriptionDeleted(event.data.object);
        break;
      case 'invoice.payment_succeeded':
        await handlePaymentSucceeded(event.data.object);
        break;
      case 'invoice.payment_failed':
        await handlePaymentFailed(event.data.object);
        break;
      default:
        console.log(`Unhandled event type: ${event.type}`);
    }

    res.json({ received: true });
  } catch (error: any) {
    console.error('Webhook handler error:', error);
    res.status(500).json({ error: 'Webhook handler failed' });
  }
});

// Webhook handlers
async function handleSubscriptionCreated(subscription: any) {
  await updateSubscriptionStatus(subscription, 'Active');
}

async function handleSubscriptionUpdated(subscription: any) {
  await updateSubscriptionStatus(subscription, 'Updated');
}

async function handleSubscriptionDeleted(subscription: any) {
  await updateSubscriptionStatus(subscription, 'Cancelled');
}

async function handlePaymentSucceeded(invoice: any) {
  await updateMonthlyPayment(invoice, 'Paid');
}

async function handlePaymentFailed(invoice: any) {
  await updateMonthlyPayment(invoice, 'Cancelled');
}

async function updateSubscriptionStatus(subscription: any, status: string) {
  try {
    const [existingSubscription] = await pool.query(
      'SELECT * FROM subscriptions WHERE subscription_id = ?',
      [subscription.id]
    ) as any[];

    if (existingSubscription && existingSubscription.length > 0) {
      await pool.execute(
        'UPDATE subscriptions SET payment_status = ?, comments = ? WHERE subscription_id = ?',
        [status, 'Status updated due to Stripe event', subscription.id]
      );

      const userId = existingSubscription[0].user_id;
      
      // Update user subscription status
      const subscriptionStatus = (status === 'Cancelled' || status === 'Expired') ? 0 : 1;
      await pool.execute(
        'UPDATE users SET subscription_status = ? WHERE id = ?',
        [subscriptionStatus, userId]
      );
    }
  } catch (error) {
    console.error('Error updating subscription status:', error);
  }
}

async function updateMonthlyPayment(invoice: any, status: string) {
  try {
    const subscriptionId = invoice.subscription;
    const customerId = invoice.customer;
    const amountPaid = invoice.amount_paid / 100;

    const [existingSubscription] = await pool.query(
      'SELECT * FROM subscriptions WHERE subscription_id = ?',
      [subscriptionId]
    ) as any[];

    if (existingSubscription && existingSubscription.length > 0) {
      await pool.execute(
        'UPDATE subscriptions SET payment_status = ?, comments = ? WHERE subscription_id = ?',
        [status, 'Status updated due to Stripe event', subscriptionId]
      );

      const userId = existingSubscription[0].user_id;
      
      // Update user subscription status
      const subscriptionStatus = (status === 'Cancelled' || status === 'Expired') ? 0 : 1;
      await pool.execute(
        'UPDATE users SET subscription_status = ? WHERE id = ?',
        [subscriptionStatus, userId]
      );
    }
  } catch (error) {
    console.error('Error updating monthly payment:', error);
  }
}

// Legacy subscription method (direct card input)
router.post('/subscribe', requireJwt, async (req: any, res) => {
  try {
    const { card_number, exp_month, exp_year, cvc, first_name, last_name } = req.body;
    const userId = getUserId(req);

    // Validate required fields
    if (!card_number || !exp_month || !exp_year || !cvc) {
      return res.status(400).json({ 
        status: false, 
        message: 'Card details are required' 
      });
    }

    // Check if user already has subscription
    const [existingSubscription] = await pool.query(
      'SELECT * FROM subscriptions WHERE user_id = ? AND comments != ""',
      [userId]
    ) as any[];

    if (existingSubscription && existingSubscription.length > 0) {
      return res.json({
        status: false,
        message: 'Already subscribed'
      });
    }

    // Create Stripe token
    const token = await stripe.tokens.create({
      card: {
        number: card_number,
        exp_month: parseInt(exp_month),
        exp_year: parseInt(exp_year),
        cvc: cvc,
        name: `${first_name} ${last_name}`
      }
    } as any);

    // Get user details
    const [users] = await pool.query(
      'SELECT email FROM users WHERE id = ?',
      [userId]
    ) as any[];

    if (!users || users.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }

    const user = users[0] as any;

    // Create customer
    const customer = await stripe.customers.create({
      email: user.email,
      description: "Kitab Cloud Plan",
      source: token.id,
    });

    // Create charge
    await stripe.charges.create({
      amount: 200, // $2.00
      currency: 'usd',
      customer: customer.id,
      description: 'Subscription Plan',
    });

    // Create subscription
    const subscription = await stripe.subscriptions.create({
      customer: customer.id,
      items: [{ price: process.env.STRIPE_PLAN_ID }],
    });

    // Store subscription in database
    await pool.execute(
      `INSERT INTO subscriptions 
       (user_id, subscription_id, customer, plan_id, subscription_start, subscription_end, 
        plan_amount, currency, \`interval\`, payment_status, type, comments, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW())`,
      [
        userId, subscription.id, customer.id, subscription.items.data[0].price.id,
        new Date((subscription as any).current_period_start * 1000).toISOString(),
        new Date((subscription as any).current_period_end * 1000).toISOString(),
        (subscription.items.data[0].price.unit_amount || 0) / 100,
        subscription.items.data[0].price.currency,
        subscription.items.data[0].price.recurring?.interval || 'month',
        'Success', 'stripe', 'Ok'
      ]
    );

    // Update user subscription status
    await pool.execute(
      'UPDATE users SET subscription_status = 1 WHERE id = ?',
      [userId]
    );

    res.json({
      status: true,
      message: 'Subscribed Successfully'
    });

  } catch (error: any) {
    console.error('Subscription failed:', error);
    res.status(500).json({
      status: false,
      message: error.message
    });
  }
});


// ==================== CANCEL SUBSCRIPTION ====================
router.post('/cancel-subscription', requireJwt, async (req: any, res) => {
  try {
    const userId = req.user?.id || req.user?.sub;
    const { subscription_id, reason } = req.body;

    if (!subscription_id) {
      return res.status(400).json({ success: false, message: 'Subscription ID is required' });
    }

    // Check if subscription exists and belongs to user
    const [subscriptions]: any = await pool.query(
      'SELECT * FROM subscriptions WHERE id = ? AND user_id = ?',
      [subscription_id, userId]
    );

    if (subscriptions.length === 0) {
      return res.status(404).json({ success: false, message: 'Subscription not found' });
    }

    const subscription = subscriptions[0];

    // If it's a Stripe subscription, cancel it via Stripe API
    if (subscription.type === 'stripe' && subscription.subscription_id) {
      try {
        const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
        
        // Cancel the subscription in Stripe
        await stripe.subscriptions.cancel(subscription.subscription_id, {
          cancellation_details: {
            comment: reason || 'User requested cancellation',
            feedback: 'other'
          }
        });

        // Update subscription status in database
        await pool.execute(
          'UPDATE subscriptions SET payment_status = ?, updated_at = NOW() WHERE id = ?',
          ['Cancelled', subscription_id]
        );

        // Update user subscription status
    await pool.execute(
          'UPDATE users SET subscription_status = 0, updated_at = NOW() WHERE id = ?',
          [userId]
        );

        return res.json({ 
          success: true, 
          message: 'Subscription cancelled successfully',
          cancelled_at: new Date().toISOString()
        });
      } catch (stripeError: any) {
        console.error('Stripe cancellation error:', stripeError);
        return res.status(500).json({ 
          success: false, 
          message: 'Failed to cancel subscription with payment provider: ' + stripeError.message 
        });
      }
    } else {
      // For non-Stripe subscriptions, just update the database
      await pool.execute(
        'UPDATE subscriptions SET payment_status = ?, updated_at = NOW() WHERE id = ?',
        ['Cancelled', subscription_id]
      );

      // Update user subscription status
      await pool.execute(
        'UPDATE users SET subscription_status = 0, updated_at = NOW() WHERE id = ?',
        [userId]
      );

      return res.json({ 
        success: true, 
        message: 'Subscription cancelled successfully',
        cancelled_at: new Date().toISOString()
      });
    }
  } catch (error: any) {
    console.error('Cancel subscription error:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
});

// Get transactions (placeholder)
router.get('/get_transaction', requireJwt, async (req: any, res) => {
  try {
    // This would need to be implemented based on your specific requirements
    res.json({ message: 'Transaction endpoint - implementation needed' });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// MPGS payment (placeholder)
router.post('/create-mpgs-payment', requireJwt, async (req: any, res) => {
  res.status(501).json({ message: 'MPGS payment not implemented' });
});

// M-Pesa endpoints (placeholders)
router.post('/subscribe_mpesa', requireJwt, async (req: any, res) => {
  res.status(501).json({ message: 'M-Pesa subscription not implemented' });
});

router.post('/check_mpesa_status', requireJwt, async (req: any, res) => {
  res.status(501).json({ message: 'M-Pesa status check not implemented' });
});

router.post('/mpesa/callbackurl', async (req: any, res) => {
  res.status(501).json({ message: 'M-Pesa callback not implemented' });
});

router.post('/payment', requireJwt, async (req: any, res) => {
	try {
		const account_no = req.body?.account_no;
		if (!account_no) return res.status(400).json({ status: false, message: 'account_no required' });
		const payload = {
			schemaVersion: '1.0',
			requestId: 'unique_requestid',
			timestamp: 'client_timestamp',
			channelName: 'WEB',
			serviceName: 'API_PREAUTHORIZE',
			serviceParams: {
				merchantUid: 'M0913510',
				apiUserId: '1007122',
				apiKey: 'API-1067578524AHX',
				paymentMethod: 'MWALLET_ACCOUNT',
				payerInfo: { accountNo: account_no },
				transactionInfo: { referenceId: 'RF123444', invoiceId: 'INV1280215', amount: '3', currency: 'USD', description: 'test direct purchase' },
			},
		};
		const r = await fetch('https://api.waafipay.net/asm', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
		const response: any = await r.json();
		if (response?.responseCode === '2001') {
			const transactionId = response?.params?.transactionId;
			if (!transactionId) return res.status(500).json({ status: false, message: 'Missing transactionId' });
			const commitPayload = {
				schemaVersion: '1.0',
				requestId: 'unique_requestid',
				timestamp: 'client_timestamp',
				channelName: 'WEB',
				serviceName: 'API_PREAUTHORIZE_COMMIT',
				serviceParams: {
					merchantUid: 'M0913510',
					apiUserId: '1007122',
					apiKey: 'API-1067578524AHX',
					paymentMethod: 'MWALLET_ACCOUNT',
					transactionId,
					description: 'PREAUTH Commited',
				},
			};
			const r2 = await fetch('https://api.waafipay.net/asm', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(commitPayload) });
			const c = await r2.json();
			if (c?.responseCode === '2001') {
				const id = req.user?.id || req.user?.sub;
				await pool.execute(
					`INSERT INTO subscriptions (user_id, subscription_id, customer, plan_id, subscription_start, subscription_end, plan_amount, currency, \`interval\`, payment_status, type, comments, created_at, updated_at)
					 VALUES (?, ?, '', '', NOW(), DATE_ADD(NOW(), INTERVAL 30 DAY), 3, 'Usd', '', 'Success', 'wafipay', 'Ok', NOW(), NOW())`,
					[id, transactionId]
				);
				return res.json({ status: true, message: 'Subscribed Successfully' });
			}
			return res.status(500).json({ status: false, message: c });
		}
		return res.status(500).json({ status: false, message: response });
	} catch (e: any) { return res.status(500).json({ status: false, message: e?.message || 'Internal error' }); }
});

export default router;