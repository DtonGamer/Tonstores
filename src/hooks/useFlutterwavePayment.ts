import { useState } from "react";
import { toast } from "react-hot-toast";
import { Order } from "./useOrders";
import { flutterwaveService } from "@/services/FlutterwaveService";

interface InitiatePaymentProps {
  order: Order;
  customerName: string;
  customerEmail: string;
  customerPhone: string;
  onSuccess: (reference: string) => void;
  onClose: () => void;
  cancelUrl?: string;
}

/**
 * Starts a Flutterwave checkout and redirects the buyer to the hosted page.
 *
 * The amount, currency and reference are decided by flutterwave-create-checkout
 * from the order row. Nothing here can change what is charged, and nothing here
 * writes order state: Flutterwave's webhook (or the verify function on the
 * success page) marks the order paid.
 */
export const useFlutterwavePayment = () => {
  const [isLoading, setIsLoading] = useState(false);
  const [showCancelConfirm, setShowCancelConfirm] = useState(false);
  const [currentOrderId, setCurrentOrderId] = useState<string | null>(null);
  const [paymentRetryAvailable, setPaymentRetryAvailable] = useState(false);

  const initializePayment = async ({
    order,
    onClose,
  }: InitiatePaymentProps) => {
    setIsLoading(true);
    setPaymentRetryAvailable(false);

    if (!order?.id) {
      toast.error("Invalid order. Please try again.");
      setIsLoading(false);
      onClose();
      return;
    }

    setCurrentOrderId(order.id);

    try {
      const response = await flutterwaveService.createCheckout(order.id);
      const link = response?.data?.link;

      if (response?.status !== "success" || !link) {
        throw new Error(response?.error || response?.message || "Could not start payment");
      }

      // Full redirect: the hosted page owns card entry and 3-D Secure.
      window.location.assign(link);
    } catch (error: any) {
      console.error("Error initializing Flutterwave checkout:", error);

      const message = String(error?.message ?? "");
      const isPolicyError =
        error?.code === "42501" || message.includes("row-level security policy");

      if (isPolicyError) {
        setPaymentRetryAvailable(true);
        toast.error("Unable to process payment. Please contact support.");
      } else {
        toast.error(message || "Failed to initialize payment. Please try again.");
      }

      setIsLoading(false);
      onClose();
    }
  };

  const handleCancelConfirm = () => setShowCancelConfirm(false);
  const handleCancelDeny = () => setShowCancelConfirm(false);

  return {
    initializePayment,
    isLoading,
    showCancelConfirm,
    handleCancelConfirm,
    handleCancelDeny,
    paymentRetryAvailable,
    currentOrderId,
  };
};
