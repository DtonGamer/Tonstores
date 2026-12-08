import { toast } from 'react-hot-toast';
import { flutterwaveService } from './FlutterwaveService';

/**
 * Service functions for handling transaction receipts
 */

/**
 * Interface for receipt sending request
 */
interface SendReceiptProps {
  reference: string;
  sellerId?: string;
}

/**
 * Send transaction receipts for a specific transaction
 * @param params - The receipt parameters
 * @returns Promise with the result
 */
export const sendTransactionReceipts = async (params: SendReceiptProps): Promise<{ success: boolean; message: string }> => {
  const { reference } = params;
  
  try {
    const result = await flutterwaveService.getReceipt({ reference });

    return {
      success: true,
      message: result.message || 'Receipt generated',
    };
  } catch (error) {
    console.error('Error sending transaction receipts:', error);
    const errorMessage = error instanceof Error ? error.message : 'Unknown error occurred';

    return {
      success: false,
      message: errorMessage,
    };
  }
};

/**
 * Send transaction receipts with UI feedback (toast notifications)
 * @param params - The receipt parameters
 */
export const sendTransactionReceiptsWithToast = async (params: SendReceiptProps): Promise<void> => {
  toast.promise(
    sendTransactionReceipts(params),
    {
      loading: 'Sending receipts...',
      success: (data) => data.message || 'Receipts sent successfully',
      error: (err) => err.message || 'Failed to send receipts',
    }
  );
};

/**
 * Interface for webhook configuration request
 */
interface ConfigureWebhookProps {
  sellerId: string;
  webhookUrl?: string;
}

// Note: the payment webhook is configured once for the platform in the
// Flutterwave dashboard, not programmatically per seller. The application's
// webhook endpoint already handles all Flutterwave events.