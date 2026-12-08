import { useState, useCallback } from "react";
import { supabase } from "@/integrations/supabase/client";
import { toast } from "@/components/ui/use-toast";
import { CartItem } from "./useCart";
import { callSupabaseFunction } from "@/utils/supabaseFunctions";

export type OrderFormData = {
  customer_name: string;
  customer_email: string;
  customer_phone: string;
  customer_address?: string;
  delivery_notes?: string;
  social_media_source?: string;
};

export type Order = {
  id: string;
  customer_name: string;
  customer_email: string;
  customer_phone: string;
  customer_address?: string;
  delivery_notes?: string;
  total_amount: number;
  status: string;
  payment_status?: string;
  escrow_status?: string;
  release_date?: string;
  catalog_id: string;
  user_id: string;
  created_at: string;
  updated_at: string;
  payment_provider?: string | null;
  payment_reference?: string | null;
  social_media_source?: string | null;
  catalogs?: {
    name: string;
    slug: string;
  };
};

export const useOrders = () => {
  const [isLoading, setIsLoading] = useState(false);
  
  // Orders are created by the create-order edge function. The browser sends only
  // product ids and quantities; prices, totals and statuses are decided on the server.
  const createOrder = async (
    catalogId: string,
    _catalogUserId: string, // kept for call-site compatibility; the server derives the seller
    formData: OrderFormData,
    items: CartItem[],
    checkoutKey: string
  ) => {
    try {
      setIsLoading(true);

      if (!catalogId || !items.length) {
        throw new Error('Missing required order data');
      }
      if (!checkoutKey) {
        throw new Error('Missing checkout session');
      }

      const result = await callSupabaseFunction('create-order', {
        catalogId,
        checkoutKey,
        customer: {
          customer_name: formData.customer_name,
          customer_email: formData.customer_email,
          customer_phone: formData.customer_phone,
          customer_address: formData.customer_address,
          delivery_notes: formData.delivery_notes,
          social_media_source: formData.social_media_source,
        },
        items: items.map((item) => ({
          productId: item.id,
          quantity: Math.floor(Number(item.quantity)),
        })),
      });

      const order = result?.data?.order;
      if (!result?.status || !order) {
        throw new Error(result?.message || 'Order creation failed');
      }

      toast({
        title: "Order placed successfully",
        description: "Your order has been submitted.",
      });

      return order;
    } catch (error: any) {
      // callSupabaseFunction throws "Function call failed (400): {json}"; show the server's message.
      let message: string = error?.message || 'Failed to create order';
      const jsonStart = message.indexOf('{');
      if (jsonStart !== -1) {
        try {
          const parsed = JSON.parse(message.slice(jsonStart));
          if (parsed?.message) message = parsed.message;
          if (parsed?.error) error.code = parsed.error;
        } catch { /* keep original message */ }
      }
      error.message = message;

      toast({
        title: "Error creating order",
        description: message,
        variant: "destructive",
      });
      throw error;
    } finally {
      setIsLoading(false);
    }
  };

  const getUserOrders = async () => {
    try {
      setIsLoading(true);

      // Get current user session
      const { data: sessionData, error: sessionError } = await supabase.auth.getSession();

      if (sessionError) {
        console.error('Error getting session:', sessionError);
        throw new Error('Authentication error');
      }

      const currentUserId = sessionData.session?.user?.id;

      if (!currentUserId) {
        throw new Error('User not authenticated');
      }

      // Query orders by user_id - Supabase RLS will handle permissions automatically
      const { data, error } = await supabase
        .from("orders")
        .select(`
          *,
          catalogs (
            name,
            slug
          )
        `)
        .eq("user_id", currentUserId)
        .order("created_at", { ascending: false });

      if (error) throw error;
      return data || [];
    } catch (error: any) {
      toast({
        title: "Error retrieving orders",
        description: error.message,
        variant: "destructive",
      });
      throw error;
    } finally {
      setIsLoading(false);
    }
  };
  
  const getOrderDetails = useCallback(async (orderId: string) => {
    try {
      setIsLoading(true);
      
      // Get order details
      const { data: orders, error } = await supabase
        .from("orders")
        .select(`
          *,
          catalogs (
            name,
            slug,
            user_id
          )
        `)
        .eq("id", orderId)
        .limit(1);
      
      if (error) {
        console.error("Error fetching order:", error);
        throw error;
      }
      
      if (!orders || orders.length === 0) {
        console.error("Order not found:", orderId);
        throw new Error("Order not found");
      }
      
      const order = orders[0];
      // Take the first order if multiple exist
      
      // Get order items with product details
      const { data: items, error: itemsError } = await supabase
        .from("order_items")
        .select(`
          id,
          quantity,
          price_at_purchase,
          product_id,
          product:product_id (
            id,
            name,
            image_url
          )
        `)
        .eq("order_id", orderId);
      
      if (itemsError) {
        console.error("Error fetching order items:", itemsError);
        throw itemsError;
      }
      
      return { order, items: items || [] };
    } catch (error: any) {
     // console.error("Error retrieving order details:", error);
    //  toast({
    //     title: "Error retrieving order details",
    //    description: error.message || "Failed to load order details",
    //    variant: "destructive",
    //  });
     // throw error;
    } finally {
      setIsLoading(false);
    }
  }, []);
  
    // Order state is server-owned: payment_status is written by the Flutterwave
  // webhook / verify-payment, and escrow release goes through
  // EscrowService (public.release_escrow). There is deliberately no client
  // order-status writer here.


  
  // Helper function to check if a user is the seller of a catalog
  const isSellerOfCatalog = async (userId: string, catalogId: string): Promise<boolean> => {
    try {
      const { data, error } = await supabase
        .from("catalogs")
        .select("user_id")
        .eq("id", catalogId)
        .single();
        
      if (error) return false;
      return data.user_id === userId;
    } catch {
      return false;
    }
  };
  
  return {
    createOrder,
    getUserOrders,
    getOrderDetails,
    isLoading
  };
};
